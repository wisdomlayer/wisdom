import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { call } from '../service/client.js';
import { CAPTURE_API, type Connection } from '../service/daemon.js';
import { harnessHome, movedFrom, spoolDir } from '../core/paths.js';
import { harnessPath, readSettings, SETTINGS_FILE, settingsOrDefaults } from '../core/settings.js';
import { hookCommand, hookState, resolveCommand, skillState, type Command, type Place } from '../harnesses/launch.js';
import { hookEvents, inspectHooks, requireTrustedHooks } from '../harnesses/codex/launch.js';
import { piCommand } from '../harnesses/pi/launch.js';
import { gitText, oldPolicyNote, POLICY_FILE, policyCommands, readPolicy, trusted, type Policy } from '../team/gitrefs.js';
import { ENTERPRISE, findStore } from '../team/team-store/index.js';
import { hookLoss, hookStates } from '../team/hookfiles.js';
import { plain, type Paint } from '../core/style.js';

export type Level = 'ok' | 'note' | 'problem';
export interface Check { level: Level; name: string; detail: string; fix?: string }

/** The newest harness versions real sessions were recorded with. A newer one may well work;
 * doctor only says so, because native formats can change between versions.
 */
const testedWith = { 'claude-code': '2.1.317', codex: '0.164.0', pi: '1.2.0' };

export function wisdomVersion(): string {
  return JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
}

/** The version a harness reports, or undefined when it cannot be found or run. */
function versionOf(program: () => Command): string | undefined {
  try {
    const { command, args } = program();
    const text = execFileSync(command, [...args, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /\d+\.\d+\.\d+/.exec(text)?.[0] ?? 'unknown';
  } catch { return undefined; }
}

/** What is working and what is not, for one project. It changes nothing: it never starts the
 * daemon or writes hooks, so what it reports is the state you were in when you ran it.
 */
export async function diagnose(dataDir: string, bins: { claude?: string; codex?: string; pi?: () => string | undefined } = {}): Promise<Check[]> {
  const project = path.dirname(path.resolve(dataDir));
  // Quiet: its Settings check below names any problem once.
  const settings = settingsOrDefaults(project, true);
  const checks = [await daemonCheck(dataDir)];
  checks.push(dashboardCheck(dataDir, checks[0]!), commitsCheck(checks[0]!));
  const version = (key: keyof typeof testedWith, found: string) => found === testedWith[key] || found === 'unknown'
    ? `version ${found}` : `version ${found}, last tested with ${testedWith[key]}`;

  // A connected harness is reported as connected. One set up only in an earlier version's separate
  // login records nothing started plainly here, so connect is the fix (policy 5.32).
  const placeOf = (key: keyof typeof testedWith): Place => hookState(dataDir, key, 'project') === 'none' ? 'home' : 'project';
  const harness = (name: string, key: keyof typeof testedWith, found: string | undefined): Check => {
    const place = placeOf(key);
    const fix = 'wisdom connect';
    const where = place === 'project' ? ' in the project\'s settings (your own login)' : '';
    const state = hookState(dataDir, key, place);
    if (place === 'home' && state !== 'none') return found
      ? { level: 'note', name, detail: `set up only in Wisdom's separate login from an earlier version, so ${name} started here is not recorded (${version(key, found)})`, fix }
      : { level: 'note', name, detail: 'set up only in Wisdom\'s separate login from an earlier version, and the harness itself was not found' };
    if (state === 'stale') return { level: 'problem', name, detail: 'its hooks point to a copy of Wisdom that has moved or gone, so live recording has stopped', fix };
    if (state === 'other') return { level: 'problem', name, detail: 'its hooks run a different copy of Wisdom, such as one left under an earlier Node version', fix };
    if (state === 'none') return found
      ? { level: 'note', name, detail: `installed (${version(key, found)}), but not set up in this project`, fix: 'wisdom connect' }
      : { level: 'note', name, detail: 'not installed' };
    if (!found) return { level: 'note', name, detail: 'hooks are set up, but the harness itself was not found' };
    const differs = found !== testedWith[key] && found !== 'unknown';
    if (settings.skill === false) return { level: differs ? 'note' : 'ok', name, detail: `hooks in place${where}, skill off in ${SETTINGS_FILE}, ${version(key, found)}` };
    const skill = skillState(dataDir, key, place);
    if (skill !== 'current') return { level: 'note', name, detail: `hooks in place${where}, ${version(key, found)}. Its reading skill is ${skill}, so its agents may not know how to read recordings.`, fix };
    return { level: differs ? 'note' : 'ok', name, detail: `hooks in place${where}, skill installed, ${version(key, found)}` };
  };
  checks.push(harness('Claude Code', 'claude-code', versionOf(() => resolveCommand(bins.claude ?? harnessPath(project, settings, 'claude-code') ?? 'claude'))));
  const codexBin = bins.codex ?? harnessPath(project, settings, 'codex') ?? 'codex';
  const codex = harness('Codex', 'codex', versionOf(() => resolveCommand(codexBin)));
  checks.push(codex.detail.startsWith('hooks in place') ? await codexTrust(codex, codexBin, dataDir, project, placeOf('codex')) : codex);
  checks.push(harness('Pi', 'pi', (bins.pi ?? (() => versionOf(() => piCommand(harnessPath(project, settings, 'pi')))))()));

  const waiting = countFiles(spoolDir(dataDir));
  checks.push(waiting
    ? { level: 'note', name: 'Spool', detail: `${waiting} event${waiting === 1 ? '' : 's'} waiting, recorded when the daemon next starts`, fix: 'wisdom daemon start' }
    : { level: 'ok', name: 'Spool', detail: 'no events waiting' });
  const moved = movedFrom(dataDir);
  if (moved) checks.push({ level: 'note', name: 'Project', detail: `moved from ${moved}. Recorded sessions follow it when the daemon next starts.` });
  if (fs.existsSync(path.join(project, SETTINGS_FILE))) {
    try {
      const read = readSettings(project);
      checks.push(read.mcp === undefined ? { level: 'ok', name: 'Settings', detail: `${SETTINGS_FILE} reads correctly` }
        : { level: 'note', name: 'Settings', detail: `${SETTINGS_FILE} reads correctly; its mcp setting does nothing since 0.7.0 (agents read through the skill; wisdom mcp is yours to add to an agent)`, fix: `remove the mcp line from ${SETTINGS_FILE}` });
    }
    catch (error) { checks.push({ level: 'problem', name: 'Settings', detail: `${error instanceof Error ? error.message : error}. Until it is fixed, Wisdom uses its defaults.`, fix: `edit ${SETTINGS_FILE}` }); }
  }
  checks.push(...await teamChecks(project, dataDir, settings));
  return checks;
}

/** Team mode: the old team file nobody reads, git hooks missing or not working, commands not trusted here, and guide settings in
 * the person's own file that team mode ignores. Nothing at all in a local repository. */
async function teamChecks(project: string, dataDir: string, settings: ReturnType<typeof settingsOrDefaults>): Promise<Check[]> {
  let policy: Policy | undefined;
  try { policy = readPolicy(project); }
  catch (error) { return [{ level: 'problem', name: 'Team', detail: `${error instanceof Error ? error.message : error}. Until it is fixed, team commands stop here.`, fix: `edit ${POLICY_FILE}` }]; }
  if (!policy) {
    const old = oldPolicyNote(project);
    return old ? [{ level: 'problem', name: 'Team', detail: old, fix: `convert it to ${POLICY_FILE}` }] : [];
  }
  const checks: Check[] = [];
  const waiting = policyCommands(policy).filter(command => !trusted(dataDir, command));
  checks.push(waiting.length
    ? { level: 'problem', name: 'Team', detail: `${POLICY_FILE} runs ${waiting.map(command => `\`${command}\``).join(' and ')} here, not trusted yet, so ${policy.check && waiting.includes(policy.check) ? 'your sessions are not pushed' : 'your guides are not written'} until you read and trust ${waiting.length === 1 ? 'it' : 'them'}`, fix: 'wisdom team trust' }
    : { level: 'ok', name: 'Team', detail: `team mode, ${POLICY_FILE} reads correctly${policyCommands(policy).length ? ', its commands are trusted here' : ''}` });
  // A store other than git comes from the enterprise package; say whether it is here (policy 11.11).
  if (policy.store && policy.store !== 'git') {
    const found = await findStore(policy.store);
    const until = { 'not-installed': 'Until it is installed', 'not-offered': 'Until the package has that store or the team file names another', broken: 'Until it loads' };
    checks.push('missing' in found
      ? { level: 'problem', name: 'Team', detail: `${found.missing.message} ${until[found.missing.why]}, nothing reaches the team.`,
        fix: found.missing.why === 'not-offered' ? `npm install -g ${ENTERPRISE}@latest, or edit ${POLICY_FILE}` : `npm install -g ${ENTERPRISE}` }
      : { level: 'ok', name: 'Team', detail: `the team's data goes to store: ${policy.store}, from ${found.from}` });
  }
  checks.push(...gitHooksCheck(project, dataDir));
  const ignored = (['model', 'turns', 'timeoutSeconds', 'extra'] as const).filter(key => settings.guides?.[key] !== undefined);
  if (ignored.length) checks.push({ level: 'note', name: 'Team', detail: `team mode: guides.${ignored.join(', guides.')} in ${SETTINGS_FILE} ${ignored.length === 1 ? 'is' : 'are'} ignored; guides are written as ${POLICY_FILE} says, the same for everyone` });
  // Whether git pull brings the team's commit links and records (wisdom team sync). The same two
  // lines relink.ts syncSpecs adds; read here without it, so the doctor stays light.
  const remote = policy.remote ?? 'origin';
  let fetchList: string[] = [];
  try { fetchList = gitText(project, ['config', '--get-all', `remote.${remote}.fetch`]).split('\n'); } catch { /* no such remote, or no fetch lines */ }
  const synced = ['links', 'records'].every(kind => fetchList.includes(`+refs/wisdom/${policy!.repoId}/${kind}/*:refs/wisdom/fetched/${kind}/*`));
  checks.push(synced ? { level: 'ok', name: 'Team', detail: `git pull brings the team's commit links and records from ${remote}` }
    : { level: 'note', name: 'Team', detail: `git pull does not bring the team's commit links and records; wisdom team fetch does`, fix: 'wisdom team sync on' });
  let outbox: { since?: string; cause?: string } | undefined;
  try { outbox = JSON.parse(fs.readFileSync(path.join(dataDir, 'links-outbox.json'), 'utf8')); } catch { outbox = undefined; }
  if (outbox) checks.push({ level: 'note', name: 'Team', detail: `commit links are waiting to be sent since ${outbox.since ?? 'an earlier push'} (${outbox.cause ?? 'the push failed'}); they are retried in the background and at each commit and push`, fix: 'git push, or wisdom team push' });
  return checks;
}

/** Team mode's four git hooks: without them nothing reaches the team, and nothing else says so. */
function gitHooksCheck(project: string, dataDir: string): Check[] {
  // Any wisdom command but this one, which changes nothing, puts them back.
  const name = 'Git hooks', fix = 'wisdom connect';
  let states: ReturnType<typeof hookStates>;
  try { states = hookStates(project, dataDir); }
  catch (error) { return [{ level: 'problem', name, detail: `could not be checked: ${error instanceof Error ? error.message.split('\n')[0] : error}` }]; }
  const of = (state: string) => states.filter(hook => hook.state === state).map(hook => hook.name);
  const missing = of('missing'), broken = of('broken'), other = of('other');
  if (missing.length || broken.length) {
    const what = [...(missing.length ? [`${missing.join(', ')} missing`] : []), ...(broken.length ? [`${broken.join(', ')} out of date or not able to run`] : [])].join('; ');
    return [{ level: 'problem', name, detail: `${what}, so ${hookLoss([...missing, ...broken])}`, fix }];
  }
  if (other.length) return [{ level: 'note', name, detail: `${other.join(', ')} run${other.length === 1 ? 's' : ''} a different copy of Wisdom`, fix }];
  return [{ level: 'ok', name, detail: `all ${states.length} in place` }];
}

async function daemonCheck(dataDir: string): Promise<Check & { health?: any }> {
  const name = 'Daemon';
  const file = path.join(dataDir, 'daemon.json');
  const stopped = { level: 'note' as const, name, detail: 'not running. It starts with the next hook or wisdom command.', fix: 'wisdom daemon start' };
  let connection: Connection;
  try { connection = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return stopped; }
  let health: any;
  try { health = await call(connection, '/health', undefined, 3000); } catch { return stopped; }
  if (health.captureApi !== CAPTURE_API) return { level: 'problem', name, detail: `running from a different version of Wisdom (PID ${connection.pid})`, fix: 'wisdom daemon stop, then wisdom daemon start', health };
  return { level: 'ok', name, detail: `running at ${connection.url} (PID ${connection.pid}), ${health.captures} session${health.captures === 1 ? '' : 's'}`, health };
}

/** Usage, the session viewer. */
function dashboardCheck(dataDir: string, daemon: Check & { health?: any }): Check {
  const name = 'Usage';
  const viewer = daemon.health?.dashboard;
  if (!viewer) return { level: 'note', name, detail: 'starts with the daemon' };
  if (viewer.url && viewer.status !== 'exited') return { level: 'ok', name, detail: viewer.url };
  if (viewer.url) return { level: 'problem', name, detail: `stopped unexpectedly. Read ${path.join(dataDir, 'dashboard.log')}` };
  return { level: 'note', name, detail: viewer.reason };
}

/** Commits on this machine: started with the daemon, as Usage is. */
function commitsCheck(daemon: Check & { health?: any }): Check {
  const name = 'Commits';
  const state = daemon.health?.commits;
  if (!state) return { level: 'note', name, detail: daemon.health ? 'the running daemon is from before Commits: wisdom daemon stop, then start' : 'starts with the daemon' };
  if (state.status === 'exited') return { level: 'problem', name, detail: `stopped unexpectedly. Read ${state.log}` };
  if (state.status === 'unavailable') return { level: 'note', name, detail: state.reason };
  return { level: 'ok', name, detail: state.url ?? 'starting' };
}

/** Codex runs a hook only after it is trusted, so being set up is not the same as working.
 * Reads Codex's hook list without starting a thread or calling a model.
 */
async function codexTrust(check: Check, command: string, dataDir: string, project: string, place: Place): Promise<Check> {
  // Connected, the project's hooks are reviewed in the person's own Codex, which also asks to trust the project.
  const fix = 'codex, here: trust this project, then review Wisdom\'s hooks in /hooks';
  try {
    const env = place === 'project' ? process.env : { ...process.env, CODEX_HOME: harnessHome(dataDir, 'codex') };
    requireTrustedHooks(await inspectHooks(resolveCommand(command), [], project, env), hookCommand('codex', dataDir, place === 'project'), false, place);
    return check;
  } catch (error) {
    const untrusted = error instanceof Error && error.message.includes('untrusted');
    return { level: 'note', name: check.name, detail: untrusted
      ? `hooks are not trusted yet (${hookEvents.length} to review), so sessions are read from their files only`
      : 'could not check hook trust', fix: untrusted ? fix : undefined };
  }
}

function countFiles(folder: string): number {
  try {
    return fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.json')).length;
  } catch { return 0; }
}

/** Plain text, one line per check, with the command that fixes it underneath. */
export function formatChecks(project: string, checks: Check[], paint: Paint = plain): string {
  const lines = [`${paint(['bold', 'cyan'], `Wisdom ${wisdomVersion()}`)} · Node ${process.versions.node}`, `Project ${project}`, ''];
  const colour = { ok: 'green', note: 'yellow', problem: 'red' } as const;
  for (const check of checks) {
    lines.push(`${paint(colour[check.level], check.level.padEnd(8))} ${paint('bold', check.name.padEnd(12))} ${check.detail}`);
    if (check.fix) lines.push(`${' '.repeat(22)}${paint('dim', 'fix:')} ${paint('bold', check.fix)}`);
  }
  const problems = checks.filter(check => check.level === 'problem').length;
  lines.push('', problems ? paint('red', `${problems} problem${problems === 1 ? '' : 's'} found.`) : paint('green', 'No problems found.'));
  return lines.join('\n');
}
