#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { SEARCH_WAIT, call, connectionAt, ensureDaemon, startDetached } from './service/client.js';
import { startDaemon } from './service/daemon.js';
import type { Connection } from './service/contract.js';
import { diagnose, formatChecks } from './setup/doctor.js';
import { wisdomVersion } from './core/version.js';
import { handoffPrompt, harnessByCommand, planHandoff } from './sessions/handoff.js';
import { connect, disconnect, ignoreDataFolder, ignoreSettingsFile, type Connectable } from './setup/connect.js';
import { usePrices } from './read/prices.js';
import { guidePrompt, guideSettings } from './team/writer.js';
import type { CommitRecord } from './team/commits.js';
import type { SessionStore } from './storage/store.js';
import { agentsTrusted, DEFAULT_MODEL, harnessOn, harnessPath, SETTINGS_FILE, settingsOrDefaults, shownAs, writeSettings, type Settings } from './core/settings.js';
import { planClone } from './sessions/clone.js';
import { confirmDeletion, deleteCommand, type DeleteAsk } from './sessions/delete.js';
import type { TeamSession } from './team/team.js';
import type { Cleaned } from './team/clean.js';
import { chooseRedactions, defaultSharePath, draftShare, findSecrets, formatFindings, homePlaces, writeShare } from './share/share.js';
import { redactSecrets } from './share/secrets.js';
import { prCheck } from './team/team.js';
import { relink, setSync, syncOn } from './team/relink.js';
import { oldPolicyNote, POLICY_FILE, policyCommands, readPolicy, trustCommands, trusted } from './team/gitrefs.js';
import { guideCommit, installHooks, LOCAL_HOOKS, pushNotes, removeHooks, runGitHook } from './team/githooks.js';
import { repairHooks } from './team/hookrepair.js';
import { agentsToRecord, atTerminal, chooseTeam, markDisconnected, offerSync, terminalAsker, unattended, type SetupIO } from './setup/setup.js';
import { modelOn, setModel } from './team/guides.js';
import { problemSummary, writtenBy } from './team/plain.js';
import { serveMcp } from './service/mcp.js';
import { paintFor, paintHelp } from './core/style.js';
import { welcome } from './setup/welcome.js';
import { findDataDir, marker, movedFrom } from './core/paths.js';
import { rememberProject } from './core/projects.js';
import { deleteRecordings, disconnectProject, stopService, uninstall } from './setup/uninstall.js';
import { writeJson } from './storage/ledger.js';
import { launchPi, piCommand } from './harnesses/pi/launch.js';
import { launchClaudeCode } from './harnesses/claude-code/launch.js';
import { launchCodex } from './harnesses/codex/launch.js';
import { resumeCommands, sessionPlace } from './harnesses/index.js';
import { hookState, resolveCommand, settingsFile, staleHooks, type Command, type Launch, type Place } from './harnesses/launch.js';

const help = `Wisdom records your coding agents' sessions, so you and your agents can read them.

Set up
  wisdom connect                  Set Wisdom up here: every installed agent (claude, codex, pi)
                                  started here records, with your own login, resumed sessions
                                  too (claude --resume, codex resume, pi --resume). In a repo with
                                  a remote it asks whether this repo shares sessions with a team;
                                  run it again to change your answers
                                  --claude-bin, --codex-bin FILE, --pi-entry FILE: another install
  wisdom disconnect               Stop recording here, taking out what connect added (in a team
                                  repo, Wisdom's git hooks too); recordings are kept
                                  --delete: then delete this project's recordings, after a yes
                                  (--yes: confirmed already; only with agents: trusted)
  wisdom uninstall                Undo Wisdom in every project on this machine: stop, disconnect,
                                  and, after a yes, delete recordings. Run it before removing
                                  Wisdom itself; it prints that last step
  wisdom doctor                   Check that everything is working
  wisdom.yaml                     Your settings for the project: connect writes it, with every
                                  default; change a line to change one

Hand work on
  wisdom handoff <claude|codex|pi|session-id> ["what it should know"]
                                  Continue the work in a new or existing session, opened in this
                                  terminal; it reads the other session first
                                  --source <session-id>: the session it reads (default: the one
                                  running this command, or the newest other one)
  wisdom ask <claude|codex|session-id> "what to answer"
                                  Ask a session in the background, while you keep working: it
                                  reads the other session (--source as for handoff), changes
                                  nothing, and its reply is printed when it is done (Ctrl+C stops
                                  waiting, not the session), with the command that continues it
  wisdom clone <session>          Carry a session on as a new one, in the same agent, holding a
                                  copy of its whole history
                                  Into codex, --trust-all-hooks (handoff, ask, clone) skips the
                                  hook review for every hook in that run

Read a session
  wisdom glance                   List recorded sessions, newest first
  wisdom glance <session>         Show one session's shape and every turn
  wisdom glance --commit <commit> Show which recorded steps made each piece of a git commit
  wisdom glance --search <words>  Find turns across sessions; repeat --search with other words for
                                  the same thing. --file PATH: turns that changed that file, or
                                  a file in that folder. --since YYYY-MM-DD: turns from that
                                  day on, from local midnight
  wisdom open <position> --capture <session>
                                  Read one turn, tool call or subagent, whole
                                  --filter NAME: leave out what a filter names (test-failures:
                                  a test run's passing lines), labelled where it did; --raw:
                                  every item whole, even with filters the team switched on
                                  --from N, --at VERSION (glance and open): read from line N, at
                                  a fixed version; a limited reply names both
  wisdom view                     Print the address of every page there is
  wisdom view usage               Usage: the live view of your sessions on this machine
  wisdom view commits [--local]   Commits on this machine: main and your branches, each commit's
                                  record and the sessions behind it, live
  wisdom view commits --team      The team's Commits, as wisdom commits deploy set it up

Delete sessions (from this machine; the project stays connected)
  wisdom delete <session>...      Delete these sessions, after listing what goes and a yes
  wisdom delete --all | --empty | --before YYYY-MM-DD | --pushed
                                  Choose them instead: every session, those with no turn, those
                                  last active before that day, those the team's store holds whole
                                  (team mode; --remote NAME). Together, they narrow each other.
                                  Sessions still recording are left out
                                  --preview: list only. --agent-copy: also your agent's own copy
                                  (its resume goes too). --yes: confirmed already; only with
                                  agents: trusted in wisdom.yaml (manual, the default: a person
                                  answers at a terminal)

Share a session
  wisdom share <session>...       A file for a teammate who has Wisdom, after a check for secrets
  wisdom import <file>            Read a teammate's shared file here, read-only
                                  --remove <share-id>: take out a share you imported
  wisdom export <session>         Markdown for anyone, no Wisdom needed, after a check for secrets
                                  --out FILE: where to save (default: .wisdom/shared-out/;
                                  export: - prints it). --redact, --keep-secrets: replace what
                                  the check finds, or keep it, without asking

Team mode (a repository with wisdom-team.yaml; wisdom connect starts it)
                                  Wisdom's git hooks put a link line on each commit, write its
                                  record and guide after it, and send both with your push. Any
                                  wisdom command puts them back if they go missing
  wisdom team trust               Read the commands wisdom-team.yaml runs on this machine (check,
                                  guides.command) and the read filter files (filters.files,
                                  .wisdom/filters/) and let them run; asked again if one changes
  wisdom team sync on|off         Whether git pull also brings the team's commit links and records
  wisdom team push                Send now what your next git push would send: your sessions and
                                  commit records
  wisdom team fetch               Bring teammates' sessions
  wisdom team clean <branch|commit>
                                  Take the teammates' sessions behind finished work off this
                                  machine. The team keeps them; a later fetch brings them back
  wisdom team delete <session>    Remove a pushed session for everyone
  wisdom team prune               Remove pushed sessions older than the policy keeps them
                                  All three list what goes, then ask; --preview: list only; --yes:
                                  confirmed already, only with agents: trusted in wisdom.yaml
                                  --remote NAME (team): another git remote than the policy's
  wisdom guide <commit>           Write that commit's guide now, before its push: plain, from the
                                  record, or by a model (--model, beta). --ignore "<session>: <reason>"
                                  leaves a whole session out, and the guide says so (repeatable)
  wisdom guide model on|off       Beta: whether a model (Haiku 5.5, or guides.model: wisdom-team.yaml's
                                  in team mode, wisdom.yaml's in local mode) writes the guide after
                                  each commit, instead of the plain one. Off by default, so a
                                  push never waits for a model. Local mode: on installs one
                                  post-commit hook, changes no commit message and pushes nothing

In CI (no data folder needed)
  wisdom team check --range A..B  Each agent commit has a guide, and its sessions are pushed
  wisdom team relink --range A..B Link commits GitHub or a rewrite gave a new sha to the records of
                                  the commits they came from (the CI job after a merge runs it);
                                  --commit-map FILE: after git filter-repo
  wisdom commits deploy           Set up the team's Commits, once, at a terminal: Vercel, a GitHub
                                  sign-in app, the CI file (--public: no sign-in, on purpose)
  wisdom commits build            The team's Commits from the remote, ready to deploy
  wisdom commits prune            Remove its older Vercel deployments

Background service
  wisdom daemon start|stop|status
  wisdom daemon run               Run it in the foreground
                                  --port N: choose a port; --no-dashboard: without Usage and
                                  Commits

Other
  wisdom mcp                      Serve the read-only MCP tool, for you to add to an agent
  wisdom --version

<session>   a session ID, its first 8 or more characters, or latest
<position>  t3 (a turn), t3/c2 (a tool call), a1 (a subagent), a1/c2, or outside

Every command
  --cwd DIR, --data DIR           Use the project at DIR, or the data folder DIR

Docs: https://github.com/wisdomlayer/wisdom
`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const separator = args.indexOf('--');
  const harnessArgs = separator < 0 ? [] : args.slice(separator + 1);
  const { positionals, values } = parseArgs({ args: separator < 0 ? args : args.slice(0, separator), allowPositionals: true,
    options: {
      data: { type: 'string' }, port: { type: 'string' }, cwd: { type: 'string' }, 'pi-entry': { type: 'string' },
      help: { type: 'boolean' }, version: { type: 'boolean' }, capture: { type: 'string' }, commit: { type: 'string' }, search: { type: 'string', multiple: true }, file: { type: 'string' }, since: { type: 'string' }, remote: { type: 'string' }, range: { type: 'string' }, from: { type: 'string' }, at: { type: 'string' },
      'claude-bin': { type: 'string' }, 'no-dashboard': { type: 'boolean' }, 'commit-map': { type: 'string' }, out: { type: 'string' }, redact: { type: 'boolean' }, 'keep-secrets': { type: 'boolean' }, json: { type: 'boolean' }, 'codex-bin': { type: 'string' }, 'trust-all-hooks': { type: 'boolean' }, source: { type: 'string' },
      public: { type: 'boolean' }, main: { type: 'string' }, model: { type: 'boolean' }, ignore: { type: 'string', multiple: true }, local: { type: 'boolean' }, team: { type: 'boolean' }, delete: { type: 'boolean' }, remove: { type: 'string' },
      filter: { type: 'string', multiple: true }, raw: { type: 'boolean' },
      all: { type: 'boolean' }, empty: { type: 'boolean' }, before: { type: 'string' }, pushed: { type: 'boolean' }, preview: { type: 'boolean' }, yes: { type: 'boolean' }, 'agent-copy': { type: 'boolean' },
      // Read only to say they are gone.
      'separate-login': { type: 'boolean' }, emit: { type: 'boolean' },
    } });
  const [command, first] = positionals;
  if (values.version) { console.log(wisdomVersion()); return; }
  if (values.help) { console.log(paintHelp(help, paintFor())); return; }
  // A person at a terminal typing wisdom alone: where this project stands, and what to run next.
  if (!command) {
    const start = path.resolve(values.cwd ?? process.cwd()), explicit = values.data ?? process.env.WISDOM_DATA_DIR;
    console.log(await welcome(start, explicit ? path.resolve(explicit) : findDataDir(start), paintFor()));
    return;
  }
  // Run by Wisdom's own git hooks; never fails, so a hook never fails git.
  if (command === 'githook') { if (first && values.data) await runGitHook(first, positionals.slice(2), path.resolve(values.data)); return; }
  // Started by `wisdom ask`, in a process of its own: runs one background harness.
  if (command === 'handoff-run') { if (first) await runBackgroundHarness(first); return; }
  const options: Record<string, string[]> = {
    connect: ['cwd', 'port', 'pi-entry', 'claude-bin', 'codex-bin'], disconnect: ['cwd', 'delete', 'yes'], uninstall: ['cwd'],
    daemon: ['cwd', 'port', 'no-dashboard'], view: ['cwd', 'port', 'local', 'team'], commits: ['cwd', 'public', 'main', 'out', 'remote'], doctor: ['cwd', 'json'], mcp: ['cwd', 'port'],
    handoff: ['cwd', 'port', 'source', 'pi-entry', 'claude-bin', 'codex-bin', 'trust-all-hooks'],
    ask: ['cwd', 'port', 'source', 'claude-bin', 'codex-bin', 'trust-all-hooks'],
    delete: ['cwd', 'port', 'all', 'empty', 'before', 'pushed', 'preview', 'yes', 'agent-copy', 'remote'],
    share: ['cwd', 'port', 'out', 'redact', 'keep-secrets'], import: ['cwd', 'port', 'remove'], export: ['cwd', 'port', 'out', 'redact', 'keep-secrets'],
    clone: ['cwd', 'port', 'pi-entry', 'claude-bin', 'codex-bin', 'trust-all-hooks'],
    glance: ['cwd', 'commit', 'search', 'file', 'since', 'from', 'at'], open: ['cwd', 'capture', 'from', 'at', 'filter', 'raw'],
    // check: `wisdom team check`'s earlier name, still run by the CI workflow of teams whose
    // file pins an earlier Wisdom (the reusable workflow calls one name for every version). Not in help.
    guide: ['cwd', 'model', 'ignore'], check: ['cwd', 'range', 'remote'], team: ['cwd', 'remote', 'range', 'commit-map', 'preview', 'yes'],
  };
  // Renamed in 0.7.0 (policy 5.34): each says the new name, with no alias.
  if (command === 'usage' || command === 'dashboard') throw new Error(`wisdom ${command} is now: wisdom view usage (wisdom view prints every page's address).`);
  if (command === 'commits' && !first) throw new Error('wisdom commits is now: wisdom view commits (this machine), or wisdom view commits --team (the deployed one). wisdom commits deploy|build|prune stay.');
  if (command === 'handoff' && values.emit) throw new Error('wisdom handoff --emit is now: wisdom ask <claude|codex|session-id> "what to answer" (in the background, reading only). wisdom handoff opens the session in this terminal.');
  if (values.emit) throw new Error('--emit is gone: wisdom ask runs a session in the background.');
  if ((command === 'handoff' || command === 'ask') && values.from) throw new Error(`--from is now --source for ${command}: wisdom ${command} <target> --source <session-id>`);
  if (command === 'team' && first === 'init') throw new Error('wisdom team init is gone: wisdom connect asks whether this repo shares sessions with a team. Run it again to change the answer.');
  const allowed = options[command];
  if (command === 'init') throw new Error('wisdom init is now part of wisdom connect: it records every installed agent, and asks whether this repo shares sessions with a team.');
  // Gone in 0.7.0 (policy 5.32): connect records the agents as people start them.
  if (command === 'track') throw new Error('wisdom track is gone: after wisdom connect, start claude, codex or pi here as you always do, and Wisdom records it.');
  if (command === 'resume') throw new Error('wisdom resume is gone: continue a session with the agent\'s own resume (claude --resume <id>, codex resume <id>, pi --resume); connected, Wisdom records it. '
    + 'A session from Wisdom\'s separate login of an earlier version: wisdom handoff <session-id> continues it.');
  if (values['separate-login']) throw new Error('--separate-login is gone: wisdom connect records each agent with your own login, so plain claude, codex and pi (and their resume) record.');
  if (!allowed) throw new Error(['start', 'stop', 'status'].includes(command) ? `Unknown command: ${command}. Did you mean: wisdom daemon ${command}?` : `Unknown command: ${command}. Run: wisdom --help`);
  for (const key of Object.keys(values)) if (key !== 'data' && !allowed.includes(key)) throw new Error(`--${key} is not valid for ${command}`);
  if (separator >= 0 && command !== 'handoff' && command !== 'ask') throw new Error('Arguments after -- are only supported by handoff and ask');
  // A handoff's words may follow its target without `--`: PowerShell drops a `--` it is given.
  if (!['share', 'handoff', 'ask', 'delete'].includes(command) && positionals.length >(['guide', 'team'].includes(command) ? 3 : ['daemon', 'import', 'export', 'clone', 'glance', 'open', 'commits', 'view'].includes(command) ? 2 : 1)) throw new Error('Unexpected positional arguments');

  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error('--port needs a number from 0 to 65535.');
  if (command === 'connect') { await connectProject(path.resolve(values.cwd ?? process.cwd()), values, port); return; }
  // Every project on this machine's list, and the one it runs in: needs no data folder here.
  if (command === 'uninstall') {
    const here = findDataDir(path.resolve(values.cwd ?? process.cwd()));
    process.exitCode = await uninstall(setupIO(), here ? path.dirname(here) : undefined);
    return;
  }
  // These work in any git checkout, with no data folder: CI, and the team's deployed page.
  if ((command === 'check' || command === 'team' && first === 'check') && values.range) {
    if (command === 'team' && positionals.length > 2) throw new Error('Use: wisdom team check --range <base>..<head>');
    const cwd = path.resolve(values.cwd ?? process.cwd());
    const result = await prCheck(cwd, values.range, values.remote);
    console.log(result.text);
    // In GitHub Actions: also as a check run on the pull request. It only reports.
    const { reportCheck } = await import('./team/checkrun.js');
    for (const line of await reportCheck(cwd, values.remote ?? readPolicy(cwd)?.remote ?? 'origin', result)) console.log(line);
    if (!result.ok) process.exitCode = 1; return;
  }
  if (command === 'view' && first === 'commits' && values.team) {
    if (values.local) throw new Error('Use one: wisdom view commits --local (this machine) or --team (the deployed one).');
    const cwd = path.resolve(values.cwd ?? process.cwd());
    console.log(teamAddress(cwd) ?? (() => { throw new Error(teamAddressMissing(cwd)); })());
    return;
  }
  // The team's Commits dashboard, in CI: no data folder either.
  if (command === 'commits' && first === 'deploy') {
    if (values.main || values.out || values.remote) throw new Error('Use: wisdom commits deploy [--public]');
    const { deployCommits, terminalIO } = await import('./visualizer/deploy.js');
    await deployCommits(path.resolve(values.cwd ?? process.cwd()), terminalIO(), { public: values.public });
    return;
  }
  if (command === 'commits' && (first === 'build' || first === 'prune')) {
    // Loaded only here: the builder is large, and git hooks run this file too.
    const { buildTeam } = await import('./visualizer/ci.js');
    const { pruneDeployments } = await import('./visualizer/vercel.js');
    if (first === 'build') {
      const result = await buildTeam(path.resolve(values.cwd ?? process.cwd()), { out: values.out, public: values.public, main: values.main, remote: values.remote });
      for (const line of result.lines) console.log(line);
      return;
    }
    const token = process.env.VERCEL_TOKEN, projectId = process.env.VERCEL_PROJECT_ID;
    if (!token || !projectId) throw new Error('wisdom commits prune needs VERCEL_TOKEN and VERCEL_PROJECT_ID (and VERCEL_ORG_ID for a team), as the CI job sets them.');
    const { kept, removed } = await pruneDeployments({ token, projectId, orgId: process.env.VERCEL_ORG_ID, api: process.env.VERCEL_API });
    console.log(kept.length ? `Kept ${kept.join(', ')}; removed ${removed.length} older deployment${removed.length === 1 ? '' : 's'}${removed.length ? `: ${removed.join(', ')}` : ''}` : 'No finished production deployment yet, so nothing was removed.');
    return;
  }
  if (command === 'commits' && (values.public || values.main || values.out || values.remote)) throw new Error('--public applies to wisdom commits build and deploy; --main, --out and --remote to build only');
  if ((command === 'team') && (first === 'relink' || first === 'sync')) {
    const cwd = path.resolve(values.cwd ?? process.cwd());
    if (first === 'relink') {
      if (positionals.length > 2) throw new Error('Use: wisdom team relink --range <base>..<head> [--commit-map FILE]');
      const result = await relink(cwd, { range: values.range, commitMap: values['commit-map'], remote: values.remote });
      for (const line of result.lines) console.log(line);
      return;
    }
    if (values.range || values['commit-map']) throw new Error('--range applies only to team check and team relink, --commit-map only to team relink');
    const on = positionals[2];
    if (on !== 'on' && on !== 'off') {
      const { remote, on: now } = syncOn(cwd, values.remote);
      console.log(`git pull ${now ? 'brings' : 'does not bring'} the team's commit links and records from ${remote}. Change it with: wisdom team sync on|off`);
      return;
    }
    const { remote, changed } = setSync(cwd, on === 'on', values.remote);
    console.log(on === 'on'
      ? `${changed ? 'Added' : 'Already there:'} two lines in .git/config (remote.${remote}.fetch), so git fetch and git pull bring the team's commit links and records into refs/wisdom/fetched/. Sessions still come with wisdom team fetch. Undo: wisdom team sync off`
      : `${changed ? 'Removed' : 'Not there:'} Wisdom's two lines in .git/config (remote.${remote}.fetch). Your other fetch settings are as they were.`);
    return;
  }
  if (command === 'team' && first === 'check') throw new Error('Use: wisdom team check --range <base>..<head>, in CI. A commit\'s guide is written and checked by itself after the commit.');
  if (command === 'team' && (values.range || values['commit-map'])) throw new Error('--range applies only to team check and team relink, --commit-map only to team relink');
  const explicit = values.data ?? process.env.WISDOM_DATA_DIR;
  const start = path.resolve(values.cwd ?? process.cwd());
  const found = explicit ? path.resolve(explicit) : findDataDir(start);
  if (!found) throw new Error(`${start} is not inside a Wisdom project. Run: wisdom connect`);
  const dataDir = found;
  // On this machine's list of Wisdom projects, for wisdom uninstall: a project set up before the
  // list existed joins it here (policy 5.36). Not by doctor, which changes nothing.
  if (command !== 'doctor') rememberProject(path.dirname(dataDir));
  if (command === 'disconnect') {
    if (values.yes && !values.delete) throw new Error('--yes goes with --delete.');
    // Who may confirm is settled before anything changes, so a refused delete leaves the project
    // as it was, still connected (policy 3.7).
    const io = setupIO();
    if (values.delete) {
      const trusted = agentsTrusted(settingsOrDefaults(path.dirname(dataDir), true));
      if (values.yes && !trusted) { console.log('Nothing changed: --yes counts only with agents: trusted in wisdom.yaml. In manual mode, the default, a person runs wisdom disconnect --delete at a terminal.'); process.exitCode = 1; return; }
      if (!values.yes && io.ask === unattended) {
        console.log('Nothing changed: deleting the recordings needs a yes from a person at a terminal. Run wisdom disconnect --delete there (wisdom disconnect alone keeps them).');
        console.log('(For agents to confirm with --yes instead, a person sets agents: trusted in wisdom.yaml.)');
        process.exitCode = 1; return;
      }
    }
    // Wisdom's git hooks go too: in a team repo they send sessions with each push.
    for (const line of disconnectProject(dataDir)) console.log(line);
    if (!values.delete) return;
    const yes = values.yes || await io.ask.yes('Delete this project\'s recordings too? Its .wisdom/ folder and wisdom.yaml go for good, and with them any session you have not pushed to a team. Your agents\' own session files stay.', false);
    if (values.yes) console.log('Confirmed with --yes, as agents: trusted in wisdom.yaml allows.');
    if (yes === undefined) { console.log('Recordings kept: deleting them needs a yes from a person at a terminal. Run wisdom disconnect --delete there.'); process.exitCode = 1; return; }
    if (!yes) { console.log('Recordings kept.'); return; }
    await stopService(dataDir);
    const error = deleteRecordings(path.dirname(dataDir));
    console.log(error ? `Recordings not deleted: ${error}. Stop what uses them, then run wisdom disconnect --delete again.` : `Recordings deleted: ${dataDir} and ${SETTINGS_FILE}.`);
    if (error) process.exitCode = 1;
    return;
  }
  if (command === 'doctor') {
    const checks = await diagnose(dataDir);
    // --json: for Usage's health strip, which the daemon fills by running this.
    if (values.json) console.log(JSON.stringify({ version: wisdomVersion(), project: path.dirname(dataDir),
      checks: checks.map(({ level, name, detail, fix }) => ({ level, name, detail, fix })) }));
    else console.log(formatChecks(path.dirname(dataDir), checks, paintFor()));
    if (checks.some(check => check.level === 'problem')) process.exitCode = 1;
    return;
  }
  const stale = command === 'disconnect' ? [] : staleHooks(dataDir);
  if (stale.length) console.error(`Wisdom's hooks for ${stale.join(', ')} point to a Wisdom build that has moved, so they cannot run. Run: wisdom connect`);
  // In a team repo, missing git hooks are put back by any command but the daemon and the MCP
  // server, which run unattended and print nothing to a person (policy 5.31).
  if (command !== 'mcp' && command !== 'daemon') {
    const repaired = repairHooks(path.dirname(dataDir), dataDir);
    if (repaired) console.error(repaired);
  }
  if (command === 'daemon') {
    if (first === 'run') {
      // Hooks start the daemon too, so a broken wisdom.yaml means the defaults here, never no daemon.
      const { daemon: chosen, prices } = settingsOrDefaults(path.dirname(dataDir));
      usePrices(prices);
      const daemon = await runDaemon(dataDir, port, !values['no-dashboard'] && chosen?.dashboard !== false, chosen?.port);
      console.error(`Wisdom listening at ${daemon.connection.url}; data: ${dataDir}`);
      const viewer = (await call(daemon.connection, '/health')).dashboard;
      console.error(viewer.url ? `Usage: ${viewer.url}` : `Usage not started: ${viewer.reason}`);
      const commits = (await call(daemon.connection, '/health')).commits;
      if (commits.status === 'unavailable') console.error(`Commits not started: ${commits.reason}`);
      const stop = () => void daemon.close();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      await daemon.closed;
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    } else if (first === 'start') {
      await showRunning(await ensureDaemon(dataDir, port, !values['no-dashboard']));
    } else if (first === 'status') await showRunning(connectionAt(dataDir));
    else if (first === 'stop') await stopDaemon(dataDir);
    else throw new Error('Use: wisdom daemon start|stop|status|run');
    return;
  }
  if (command === 'view') {
    if (first !== undefined && first !== 'usage' && first !== 'commits') throw new Error('Use: wisdom view [usage | commits [--local|--team]]');
    if ((values.local || values.team) && first !== 'commits') throw new Error('--local and --team go with wisdom view commits.');
    // Both pages run with the daemon: started here if it is not running yet.
    const { usage, commits } = await pages(await ensureDaemon(dataDir, port));
    if (first === 'usage') { if (!usage.url) throw new Error(`Usage is not running: ${usage.reason}`); console.log(usage.url); return; }
    if (first === 'commits') { if (!commits.url) throw new Error(`Commits is not running: ${commitsLine(commits)}`); console.log(commits.url); return; }
    const project = path.dirname(dataDir);
    console.log(`Usage            ${usage.url ?? `not running: ${usage.reason}`}`);
    console.log(`Commits (here)   ${commits.url ?? `not running: ${commitsLine(commits)}`}`);
    if (readPolicy(project)) console.log(`Commits (team)   ${teamAddress(project) ?? 'not deployed yet: an admin runs wisdom commits deploy, once'}`);
    return;
  }
  if (command === 'handoff' || command === 'ask') { process.exitCode = await handoff(first, values, [...positionals.slice(2), ...harnessArgs].join(' '), dataDir, port, command === 'ask'); return; }
  if (command === 'delete') {
    const ask: DeleteAsk = { names: positionals.slice(1), all: values.all, empty: values.empty, before: values.before, pushed: values.pushed,
      preview: values.preview, yes: values.yes, agentCopy: values['agent-copy'], remote: values.remote };
    if (ask.remote && !ask.pushed) throw new Error('--remote goes with --pushed.');
    if (ask.preview && ask.yes) throw new Error('--preview deletes nothing, so it takes no --yes.');
    process.exitCode = await deleteCommand(await ensureDaemon(dataDir, port), ask, agentsTrusted(settingsOrDefaults(path.dirname(dataDir))), setupIO());
    return;
  }
  if (command === 'share') { process.exitCode = await share(positionals.slice(1), values, dataDir, port); return; }
  if (command === 'import') { await importShare(first, dataDir, port, values.remove); return; }
  if (command === 'export') { process.exitCode = await exportMarkdown(first, values, dataDir, port); return; }
  if (command === 'clone') { process.exitCode = await clone(first, values, dataDir, port); return; }
  if (command === 'mcp') { await serveMcp(await ensureDaemon(dataDir, port)); return; }
  if (command === 'guide' || command === 'check' || command === 'team') { process.exitCode = await teamCommand(command, positionals.slice(1), values, dataDir); return; }
  // glance and open: the same request an agent sends through MCP, printed as the same text.
  const number = (flag: string, value?: string) => {
    if (value !== undefined && !/^\d+$/.test(value)) throw new Error(`${flag} needs a whole number.`);
    return value === undefined ? undefined : Number(value);
  };
  const reading = { from: number('--from', values.from), at: number('--at', values.at) };
  if (command === 'open' && !first) throw new Error('Use: wisdom open POSITION --capture CAPTURE|latest');
  const input = command === 'glance' ? { capture: first, glance: true, commit: values.commit, search: values.search, file: values.file, since: values.since, ...reading } : { capture: values.capture, open: first, filter: values.filter, raw: values.raw || undefined, ...reading };
  // A search may build its index first: the first one after a start reads every session.
  console.log((await call(await ensureDaemon(dataDir), '/ledger', input, values.search || values.file !== undefined ? SEARCH_WAIT : undefined)).text);
}

/** What the running service is, in the same words whichever command asked. */
async function showRunning(connection: Connection): Promise<void> {
  const health = await call(connection, '/health');
  const viewer = health.dashboard;
  console.log('Wisdom is running.');
  console.log(`  Address    ${connection.url} (PID ${connection.pid})`);
  console.log(`  Usage      ${dashboardLine(viewer)}`);
  console.log(`  Commits    ${commitsLine(health.commits)}`);
  console.log(`  Sessions   ${health.captures}`);
}

function dashboardLine(viewer: any): string {
  if (!viewer.url) return `not started. ${viewer.reason}`;
  return viewer.status === 'exited' ? `stopped unexpectedly. Read ${viewer.log}` : viewer.url;
}

/** Commits writes its address once listening, so just after a start it may have none yet. */
function commitsLine(state: any): string {
  if (!state) return 'not started: the running daemon is from before Commits.';
  if (state.status === 'unavailable') return `not started. ${state.reason}`;
  if (state.status === 'exited') return `stopped unexpectedly. Read ${state.log}`;
  return state.url ?? 'starting';
}

/** Stopping something already stopped is not a failure, and "stopped" is only said once it is. */
async function stopDaemon(dataDir: string): Promise<void> {
  const state = await stopService(dataDir);
  console.log(state === 'not running' ? 'Wisdom is not running.' : state === 'stopped' ? 'Wisdom stopped.' : 'Wisdom is stopping.');
}

/** The daemon's first port is 7434, or wisdom.yaml's daemon.port, with Usage on the next and
 * Commits on the one after; when another project's daemon holds it, the next free three are
 * used (daemon.json says which). An explicit --port is used as given.
 */
async function runDaemon(dataDir: string, port: number | undefined, viewers: boolean, first = 7434) {
  for (let candidate = port ?? first; ; candidate += 3) {
    const on = viewers && candidate > 0;
    try { return await startDaemon(dataDir, candidate, { dashboardPort: on ? candidate + 1 : undefined, commitsPort: on ? candidate + 2 : undefined }); }
    catch (error: any) { if (port !== undefined || error?.code !== 'EADDRINUSE' || candidate >= first + 60) throw error; }
  }
}

const names: Record<Connectable, string> = { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi' };

/** The handoff prompt as wisdom.yaml shows it: made by the code that makes every handoff's, with
 * example facts, so it can never differ from what is sent. */
function promptsShown(): string {
  const from = { captureId: 'SESSION-ID', harness: 'claude-code', status: 'ended', lastObservedAt: '', tokens: { total: 0 } };
  const facts = { turns: 4, changed: ['src/app.ts'], git: { branch: 'main', commit: '83b3a31', uncommitted: 1 }, extra: '<handoff.extra>' };
  const emitted = handoffPrompt(from, false, '', facts, true).split('\n');
  return shownAs('The handoff prompt Wisdom sends, with example facts (to read; not a setting):',
    handoffPrompt(from, false, '<your words>', facts))
    + shownAs('With wisdom ask, it ends instead:', emitted.slice(emitted.indexOf('Only read: change no files and run nothing that changes anything, even if asked above.')).join('\n'))
    + shownAs('The commit guide prompt (Claude Code writer), up to its per-commit part (to read; not a setting):', guidePromptShown());
}

/** The guide writer's prompt for an example commit with no steps: its rules and shape, which
 * every commit's prompt starts with, cut before the commit's own items and evidence. */
function guidePromptShown(): string {
  const record = { kind: 'wisdom-commit-record', version: 1, made: 'now', madeAt: '', wisdomVersion: '', steps: [], files: [], sessions: [],
    commit: { sha: 'COMMIT', parent: undefined, committedAt: '', tree: '', subject: '<subject>' } } as unknown as CommitRecord;
  const lines = guidePrompt({} as SessionStore, record, true, '<guides.extra>').split('\n');
  return lines.slice(0, lines.indexOf('## Sessions')).join('\n').trimEnd();
}

/** Make a folder a Wisdom project: its data folder, marked, and kept out of git, since session
 * files and payloads are stored unredacted.
 */
function makeProject(project: string): { dataDir: string; fresh: boolean; settings: string | undefined } {
  if (!fs.existsSync(project)) throw new Error(`${project} does not exist`);
  const dataDir = path.join(project, '.wisdom');
  const fresh = !fs.existsSync(path.join(dataDir, marker));
  fs.mkdirSync(dataDir, { recursive: true });
  if (fresh) writeJson(path.join(dataDir, marker), { project, createdAt: new Date().toISOString() });
  ignoreDataFolder(project);
  rememberProject(project);
  const excluded = ignoreSettingsFile(project);
  const written = writeSettings(project, promptsShown());
  const settings = written === 'written' ? `Settings: ${SETTINGS_FILE}, every default shown and commented out.${excluded ? ' Git ignores it.' : ''}`
    : written === 'refreshed' ? `Settings: ${SETTINGS_FILE} shows this version's defaults now.`
    : written === 'kept' ? undefined
    : `Settings: ${written.invalid}. Until it is fixed, Wisdom uses its defaults.`;
  return { dataDir, fresh, settings };
}

/** In a team-mode repository, Wisdom's git hooks; in a local one, only the post-commit hook,
 * and only when the person turned the guide model on (wisdom guide model on). Run again, it repairs them. */
function teamHooks(project: string, dataDir: string): void {
  try {
    const policy = readPolicy(project);
    if (!policy) {
      const old = oldPolicyNote(project);
      if (old) console.log(old);
      if (!modelOn(dataDir)) return;
      const { dir } = installHooks(project, dataDir, LOCAL_HOOKS);
      console.log(`A model writes a guide after each commit (wisdom guide model on): Wisdom's post-commit hook is in ${dir}. Stop it with: wisdom guide model off`);
      return;
    }
    const { dir, chained } = installHooks(project, dataDir);
    console.log(`Wisdom's git hooks are in ${dir}${chained.length ? ` (your own ${chained.join(', ')} still ${chained.length === 1 ? 'runs' : 'run'} first)` : ''}.`);
    const waiting = policyCommands(policy).filter(command => !trusted(dataDir, command));
    if (waiting.length) console.log(`${POLICY_FILE} asks to run ${waiting.map(command => `\`${command}\``).join(' and ')} on this machine. `
      + 'Nothing runs until you read it and trust it: wisdom team trust');
  } catch (error) { console.log(`Wisdom's git hooks are not installed. ${error instanceof Error ? error.message : error}`); }
}

/** Sessions removed for everyone: the team's dashboard, if there is one, drops them now (gh) or says when. */
async function afterRemoval(project: string, remote?: string): Promise<void> {
  try {
    const { rebuildDashboard } = await import('./visualizer/rebuild.js');
    const { terminalIO } = await import('./visualizer/deploy.js');
    const io = terminalIO();
    const line = rebuildDashboard(project, remote ?? readPolicy(project)?.remote ?? 'origin', args => io.gh(args));
    if (line) console.log(line);
  } catch { /* the removal itself is done; the dashboard catches up at its next build */ }
}

/** Usage's and this machine's Commits' state, once Commits has its address (it starts a moment
 * after the daemon). */
async function pages(connection: Connection): Promise<{ usage: any; commits: any }> {
  let health = await call(connection, '/health');
  for (let attempt = 0; attempt < 50 && health.commits?.status === 'running' && !health.commits.url; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    health = await call(connection, '/health');
  }
  return { usage: health.dashboard, commits: health.commits };
}

/** The team's deployed Commits, as `wisdom commits deploy` wrote it in wisdom-team.yaml. */
function teamAddress(project: string): string | undefined {
  try { return (readPolicy(project) as { commits?: { url?: string } } | undefined)?.commits?.url; } catch { return undefined; }
}

function teamAddressMissing(project: string): string {
  let team = false;
  try { team = !!readPolicy(project); } catch { /* a broken file: no address either */ }
  return team ? 'The team\'s Commits is not deployed yet: an admin runs wisdom commits deploy, once, and commits wisdom-team.yaml. This machine\'s: wisdom view commits'
    : 'This repository is not in team mode, so there is no team Commits. This machine\'s: wisdom view commits';
}

/** Questions for a person at a terminal; with no one to ask, none (setup.ts says what then). */
function setupIO(): SetupIO {
  return { say: line => console.log(line), ask: atTerminal() ? terminalAsker() : unattended };
}

/** `wisdom commits deploy`, as connect offers it. */
async function deployDashboard(project: string): Promise<void> {
  const { deployCommits, terminalIO } = await import('./visualizer/deploy.js');
  await deployCommits(project, terminalIO());
}

/** The harnesses that run here: each is asked for its version, whatever wisdom.yaml says. */
function installedHarnesses(values: any, project: string, settings: Settings): Connectable[] {
  const programs: Record<Connectable, () => Command> = {
    'claude-code': () => resolveCommand(values['claude-bin'] ?? harnessPath(project, settings, 'claude-code') ?? 'claude'),
    codex: () => resolveCommand(values['codex-bin'] ?? harnessPath(project, settings, 'codex') ?? 'codex'),
    pi: () => piCommand(values['pi-entry'] ?? harnessPath(project, settings, 'pi')),
  };
  return (Object.keys(programs) as Connectable[]).filter(harness => {
    try { const { command, args } = programs[harness](); execFileSync(command, [...args, '--version'], { windowsHide: true, stdio: 'ignore' }); return true; }
    catch { return false; }
  });
}

/** `wisdom connect`: every installed agent is recorded; a question only about team mode
 * (setup.ts: in a repository with a remote, whether it shares sessions with a team), then
 * Wisdom's hook in each agent's settings, so
 * plain `claude`, `codex` and `pi` started here record with the person's own login, and so do
 * their own resumes. An agent whose project settings git tracks is left out, and the reason said:
 * Wisdom never writes this machine's paths into a file teammates get (policy 5.32). Run again,
 * it refreshes all of it. */
async function connectProject(project: string, values: any, port?: number): Promise<void> {
  const { dataDir, fresh, settings } = makeProject(project);
  markDisconnected(dataDir, false);
  const io = setupIO();
  console.log(fresh ? `Setting up Wisdom in ${project}.` : `Wisdom is already set up in ${project}: its hooks and skills are refreshed.`);
  const known = fresh ? undefined : movedFrom(dataDir);
  if (known) console.log(`This project moved from ${known}. Its recorded sessions follow it when the daemon starts.`);
  const before = settingsOrDefaults(project);
  const found = installedHarnesses(values, project, before);
  const { on: chosen, off } = agentsToRecord(found, before);
  const team = await chooseTeam(project, io, () => deployDashboard(project));
  teamHooks(project, dataDir);
  if (team !== 'local') await offerSync(project, io);

  const result = connect(dataDir, chosen, new Date(), off);
  const next: Record<Connectable, string> = {
    'claude-code': 'claude   (start it in this folder, not a subfolder)',
    codex: 'codex    (trust this project if it asks, then review Wisdom\'s hooks once in /hooks)',
    pi: 'pi       (start it in this folder, and trust this project when it asks)',
  };
  console.log('\nStart your agent here as you always do, with your own login:');
  for (const harness of Object.keys(names) as Connectable[]) {
    let line: string;
    if (result.kept.includes(harness)) line = `not found now, so its earlier connection was left as it was (git still ignores its files). Run wisdom connect again where ${harness === 'claude-code' ? 'claude' : harness} is on PATH to refresh it.`;
    else if (!found.includes(harness)) line = 'not installed. Run wisdom connect again after installing it.';
    else if (!chosen.includes(harness)) line = `off in ${SETTINGS_FILE} (harnesses), so not recorded.`;
    else if (result.connected.includes(harness)) line = next[harness];
    else line = `not recorded: git tracks ${path.relative(project, settingsFile(dataDir, harness, 'project'))}, and Wisdom will not put this machine's paths in a file your teammates get. Untrack it (git rm --cached) and run wisdom connect again to record it.`;
    console.log(`  ${names[harness].padEnd(12)} ${line}`);
  }
  if (result.files.length) {
    console.log(`\nWisdom added its hook${before.skill === false ? '' : ' and reading skill'} to: ${result.files.map(file => path.relative(project, file)).join(', ') || 'nothing'}.`);
    console.log(result.excluded ? 'They are listed in .git/info/exclude, so git ignores them and they never reach your teammates. wisdom disconnect removes them.'
      : 'This folder is not a git repository, so nothing was excluded from git. wisdom disconnect removes them.');
  }
  await ensureDaemon(dataDir, port);
  if (settings) console.log(settings);
  console.log('Keep .wisdom/ private: it holds your sessions, unredacted. Git ignores it, but leave it out of zips and synced folders.');
}

/** Start a harness in this project, for handoff and clone. Connected (`place` project), it runs
 * with the person's own home and login, and the project's settings record it. `place` home only
 * continues a session an earlier version recorded in Wisdom's separate login: it runs with that
 * home in the data folder, whose hooks record it; no new session starts there (policy 5.32).
 * With `output`, it runs in the background (see runHarness).
 */
async function startAgent(harness: string | undefined, values: any, args: string[], dataDir: string, port: number | undefined, env: Record<string, string>, place: Place, output?: Output): Promise<number> {
  const name = harnessByCommand[harness ?? ''];
  if (place === 'project' && name && hookState(dataDir, name as Connectable, 'project') === 'none') {
    throw new Error(`This ${names[name as Connectable]} session runs with your own login, and this project is not connected, so it would not be recorded. Run: wisdom connect`);
  }
  // Claude Code and Pi load a project's settings only when started in its own folder (verified on
  // 2.1.319 and 1.2.0), so a connected session starts there; Codex finds them from any folder below.
  const asked = path.resolve(values.cwd ?? process.cwd());
  const cwd = place === 'project' && name !== 'codex' ? path.dirname(path.resolve(dataDir)) : asked;
  if (path.relative(cwd, asked)) console.error(`Starting in ${cwd}, the project's folder: there ${names[name as Connectable]} loads the settings that record it.`);
  const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
  if (values['pi-entry'] && harness !== 'pi') throw new Error('--pi-entry applies only to a Pi session');
  if (values['claude-bin'] && harness !== 'claude') throw new Error('--claude-bin applies only to a Claude Code session');
  if ((values['codex-bin'] || values['trust-all-hooks']) && harness !== 'codex') {
    throw new Error('--codex-bin and --trust-all-hooks apply only to a Codex session');
  }
  // Another installation: the flag, or else the one wisdom.yaml names.
  const project = path.dirname(path.resolve(dataDir));
  const chosen = settingsOrDefaults(project);
  const launch: Launch = harness === 'pi' ? launchPi({ entry: values['pi-entry'] ?? harnessPath(project, chosen, 'pi'), args, dataDir, place })
    : harness === 'claude' ? launchClaudeCode({ command: values['claude-bin'] ?? harnessPath(project, chosen, 'claude-code'), args, dataDir, place })
    : harness === 'codex' ? await launchCodex({ command: values['codex-bin'] ?? harnessPath(project, chosen, 'codex'), args, dataDir, cwd, trustAllHooks: values['trust-all-hooks'], place })
    : (() => { throw new Error(`Wisdom cannot start ${harness}: use claude, codex or pi`); })();
  await ensureDaemon(dataDir, port);
  console.error(place === 'project' ? 'Wisdom records this session through the project\'s settings, with your own login.'
    : 'Wisdom records this session in the separate login it ran in (from an earlier version of Wisdom).');
  // The ledger skill calls this installation's CLI from the project.
  const own = { ...env, ...launch.env, WISDOM_CLI_PATH: cliPath };
  return output ? runInBackground(launch, cwd, own, output) : runHarness(launch, cwd, { ...withoutCaller(process.env), ...own });
}

/** The session that ran this command keeps its WISDOM_SESSION: a harness started here is another session. */
function withoutCaller(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { WISDOM_SESSION: _caller, ...rest } = env;
  return rest;
}

/** What to do with possible secrets: a flag, else wisdom.yaml's share.secrets, else ask. A choice
 * the file made is said, so nothing is redacted or kept without a line saying why. */
function secretsChoice(values: any, settings: Settings, found: number, say: (line: string) => void): { redact?: boolean; keep?: boolean } {
  if (values.redact || values['keep-secrets']) return { redact: values.redact, keep: values['keep-secrets'] };
  const chosen = settings.share?.secrets ?? 'ask';
  if (chosen !== 'ask' && found) say(chosen === 'redact' ? `Redacting them all, as ${SETTINGS_FILE} says (share.secrets: redact).` : `Keeping them as they are, as ${SETTINGS_FILE} says (share.secrets: keep).`);
  return { redact: chosen === 'redact', keep: chosen === 'keep' };
}

/** Write one file a teammate can read: chosen sessions, their evidence, no logins. What looks
 * like a secret is shown first, and is redacted in the file, kept, or the share cancelled.
 */
async function share(refs: string[], values: any, dataDir: string, port?: number): Promise<number> {
  if (!refs.length) throw new Error('Use: wisdom share SESSION... [--out FILE] [--redact | --keep-secrets]');
  if (values.redact && values['keep-secrets']) throw new Error('--redact and --keep-secrets are alternatives; choose one.');
  const chosen = settingsOrDefaults(path.dirname(path.resolve(dataDir)));
  const draft = await draftShare(await ensureDaemon(dataDir, port), refs);
  if (draft.findings.length) console.log(formatFindings(draft.findings));
  const prompt = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  let redact;
  try { redact = await chooseRedactions(draft.findings, secretsChoice(values, chosen, draft.findings.length, console.log), prompt && (question => prompt.question(question))); }
  finally { prompt?.close(); }
  if (!redact) { console.log('Cancelled. Nothing was written.'); return 1; }
  const out = path.resolve(values.out ?? defaultSharePath(dataDir, draft));
  const { file, bytes } = writeShare(draft, redact, out);
  const records = draft.sessions.reduce((n, session) => n + session.records.length, 0);
  const files = draft.pieces.length - records;
  const size = bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  console.log(`\nSaved ${file} (${size}): ${draft.sessions.length === 1 ? '1 session' : `${draft.sessions.length} sessions`}, ${records} records, ${files} files.`);
  if (redact.length) console.log(`Redacted ${redact.length === 1 ? '1 value' : `${redact.length} values`} in this file. Your recording is unchanged.`);
  if (draft.findings.length > redact.length) console.log(`Kept ${draft.findings.length - redact.length} you chose to keep.`);
  if (draft.unscanned) console.log(`${draft.unscanned} files are not text, so the check could not read them.`);
  if (draft.homePlaces) console.log(`Your home folder path appears in ${draft.homePlaces} places, and it includes your username.`);
  const project = path.dirname(dataDir);
  if (!path.relative(project, file).startsWith('..') && path.relative(dataDir, file).startsWith('..')) console.log('This file is inside your project. Keep it out of git.');
  console.log('No logins are included. The check can miss secrets, so look through what you send.');
  return 0;
}

/** Carry a session on as a new session of the same harness in this project: its history
 * copied, recorded from the clone onward. The original, own or shared, is never changed.
 */
async function clone(ref: string | undefined, values: any, dataDir: string, port?: number): Promise<number> {
  if (!ref) throw new Error('Use: wisdom clone SESSION');
  const project = path.resolve(values.cwd ?? path.dirname(dataDir));
  const plan = await planClone(await ensureDaemon(dataDir, port), dataDir, ref, project);
  const { manifest, turns, sharedFrom } = plan.source;
  console.error(`Cloned ${manifest.harness} session ${manifest.captureId}${sharedFrom ? ` (shared from ${sharedFrom})` : ''}, ${turns === 1 ? '1 turn' : `${turns} turns`}, into new session ${plan.sessionId}.`);
  console.error('Wisdom records it from here on. The cloned turns stay readable in the original.');
  if (plan.differing.length) {
    const shown = plan.differing.slice(0, 5).join(', ') + (plan.differing.length > 5 ? `, and ${plan.differing.length - 5} more` : '');
    console.error(`Note: ${plan.differing.length === 1 ? '1 file differs' : `${plan.differing.length} files differ`} on disk from what this session remembers: ${shown}.`);
  }
  try { return await startAgent(plan.command, { ...values, cwd: project }, plan.args, dataDir, port, {}, plan.place); }
  catch (error) {
    // The copy is already saved, so say how to start it once the agent can run.
    const later = resumeCommands(dataDir, plan.source.manifest.harness, plan.sessionId, project, plan.file);
    console.error(`${error instanceof Error ? error.message : error}\nThe clone is saved as session ${plan.sessionId}. Start it later with:\n  ${process.platform === 'win32' ? later.powershell : later.posix}`);
    return 1;
  }
}

/** One session as Markdown, for people without Wisdom: a PR, an issue, docs. The same check
 * for secrets as share runs first. Messages go to stderr, so `--out -` prints only the document.
 */
async function exportMarkdown(ref: string | undefined, values: any, dataDir: string, port?: number): Promise<number> {
  if (!ref) throw new Error('Use: wisdom export SESSION [--out FILE|-] [--redact | --keep-secrets]');
  if (values.redact && values['keep-secrets']) throw new Error('--redact and --keep-secrets are alternatives; choose one.');
  const { captureId, markdown } = await call(await ensureDaemon(dataDir, port), '/view', { view: 'markdown', capture: ref });
  // A finding is placed by the turn heading above it.
  const place = (index: number) => [...markdown.slice(0, index).matchAll(/^## (t\d+|Outside any turn)/gm)].at(-1)?.[1] ?? 'header';
  const chosen = settingsOrDefaults(path.dirname(path.resolve(dataDir)));
  const findings = findSecrets([{ text: markdown, place }]);
  if (findings.length) console.error(formatFindings(findings));
  const prompt = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  let redact;
  try { redact = await chooseRedactions(findings, secretsChoice(values, chosen, findings.length, console.error), prompt && (question => prompt.question(question))); }
  finally { prompt?.close(); }
  if (!redact) { console.error('Cancelled. Nothing was written.'); return 1; }
  const document = redactSecrets(markdown, new Map(redact.map(finding => [finding.value, finding.kind])));
  if (values.out === '-') { process.stdout.write(document); return 0; }
  const out = path.resolve(values.out ?? path.join(dataDir, 'shared-out', `${captureId.slice(0, 8)}.md`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, document);
  console.error(`Saved ${out}.`);
  if (redact.length) console.error(`Redacted ${redact.length === 1 ? '1 value' : `${redact.length} values`} in this file. Your recording is unchanged.`);
  if (findings.length > redact.length) console.error(`Kept ${findings.length - redact.length} you chose to keep.`);
  const home = homePlaces([document]);
  if (home) console.error(`Your home folder path appears in ${home} places, and it includes your username.`);
  if (!path.relative(path.dirname(dataDir), out).startsWith('..') && path.relative(dataDir, out).startsWith('..')) console.error('This file is inside your project. Keep it out of git.');
  console.error('The check can miss secrets, so look through it before you post it.');
  return 0;
}

/** Read a teammate's share file in this project. The daemon builds a read-only copy; this
 * project's own recordings are never touched.
 */
async function importShare(file: string | undefined, dataDir: string, port?: number, remove?: string): Promise<void> {
  if (remove !== undefined) {
    if (file) throw new Error('Use: wisdom import FILE, or wisdom import --remove SHARE-ID');
    const result = await call(await ensureDaemon(dataDir, port), '/import', { remove });
    console.log(`Removed share ${result.share} of session ${result.captureId}.`);
    return;
  }
  if (!file) throw new Error('Use: wisdom import FILE, or wisdom import --remove SHARE-ID');
  const result = await call(await ensureDaemon(dataDir, port), '/import', { file: path.resolve(file) });
  const when = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}Z`;
  const sessions: { captureId: string; harness: string; state: 'new' | 'here' | 'yours'; share?: string; turns?: number }[] = result.sessions;
  const added = sessions.filter(session => session.state === 'new').length;
  const from = `from ${result.shared.project}, shared ${when(result.shared.sharedAt)}`;
  console.log(added ? `Shared with you ${from}, ${added === 1 ? '1 share' : `${added} shares`}, each named by its share ID:` : `Nothing new ${from}:`);
  for (const session of sessions) {
    const what = session.state === 'new' ? `${session.turns === 1 ? '1 turn' : `${session.turns} turns`}, session ${session.captureId}`
      : session.state === 'here' ? `already here: this file was imported before, session ${session.captureId}`
      : 'recorded in this project, so your own recording is what reads show; not kept';
    console.log(`  ${session.share ?? session.captureId}  ${session.harness}  ${what}`);
  }
  if (added && result.shared.redactions) console.log(`The sender redacted ${result.shared.redactions === 1 ? '1 value' : `${result.shared.redactions} values`}.`);
  const readable = sessions.find(session => session.share);
  if (readable) console.log(`Read-only, as recorded on the sender's machine. Read it with: wisdom glance ${readable.share} · remove it with: wisdom import --remove ${readable.share}`);
}

/** `wisdom handoff`: continue work in another session that reads this one first, a new session
 * in any harness or an existing one resumed, opened in this terminal. `wisdom ask` (`emit`): the
 * same in the background, changing nothing (each adapter's `background` holds it to reading);
 * this command waits and prints its reply and the agent's own command that continues it, and
 * stopping the wait (Ctrl+C) leaves it working. A running session cannot take outside input, so
 * for one the prompt is printed to paste instead.
 */
async function handoff(target: string | undefined, values: any, words: string, dataDir: string, port?: number, emit = false): Promise<number> {
  const verb = emit ? 'ask' : 'handoff';
  if (!target) throw new Error(emit ? 'Use: wisdom ask claude|codex|SESSION-ID [--source SESSION-ID] "what to answer"'
    : 'Use: wisdom handoff claude|codex|pi|SESSION-ID [--source SESSION-ID] ["what it should know"]');
  const connection = await ensureDaemon(dataDir, port);
  const plan = await planHandoff(connection, target, values.source, words, path.dirname(path.resolve(dataDir)), process.env.WISDOM_SESSION, emit);
  if (plan.target?.status === 'recording') {
    console.error(`Session ${plan.target.captureId} is still running, so Wisdom cannot start it. Paste this into it instead,`
      + ` or ${emit ? 'ask' : 'hand the work to'} a new session: wisdom ${verb} ${plan.command} --source ${plan.from.captureId}\n`);
    console.log(plan.prompt);
    return 1;
  }
  if (plan.note) console.error(`Note: ${plan.note}`);
  const reads = `it reads ${plan.from.harness} session ${plan.from.captureId} first.`;
  console.error(emit ? `Asking ${plan.target ? `${plan.target.harness} session ${plan.target.captureId}` : `a new ${plan.command} session`}, in the background; ${reads}`
    : plan.target ? `Resuming ${plan.target.harness} session ${plan.target.captureId}; ${reads}` : `Starting a new ${plan.command} session; ${reads}`);
  // A resumed session continues in the home it ran in (an earlier version's separate login, for
  // an old one); a new one always runs connected.
  const place = plan.target ? sessionPlace(dataDir, plan.target.harness, plan.targetSource) : 'project';
  if (!emit) return startAgent(plan.command, { ...values, cwd: plan.cwd ?? values.cwd }, plan.args, dataDir, port, plan.env, place);
  const folder = path.join(dataDir, 'handoffs');
  fs.mkdirSync(folder, { recursive: true });
  const base = path.join(folder, plan.handoffId);
  const output = { reply: `${base}.txt`, log: `${base}.log`, code: `${base}.code`, spec: `${base}.json` };
  process.once('SIGINT', () => { console.error(`\nStopped waiting. The session goes on; its answer will be in ${output.reply}`); process.exit(130); });
  const code = await startAgent(plan.command, { ...values, cwd: plan.cwd ?? values.cwd }, plan.args, dataDir, port, plan.env, place, output);
  if (code !== 0) {
    const last = fs.readFileSync(output.log, 'utf8').trim().split(/\r?\n/).at(-1);
    console.error(`No answer: ${plan.command} exited with code ${code}${last ? `: ${last}` : ''}. Its log: ${output.log}`);
    return code;
  }
  // Its hooks report the session it ran in; without them Wisdom cannot say which it was.
  const session: string | undefined = plan.target?.captureId
    ?? await call(connection, '/resolve', { handoff: plan.handoffId }).then(found => found.captureId, () => undefined);
  const reply = fs.readFileSync(output.reply, 'utf8').trim();
  console.log(session ? `Answered: ${plan.target ? `${plan.target.harness} session ${session}, after reading` : `new ${plan.command} session ${session}, after reading`} ${plan.from.captureId}.`
    : `Answered, but Wisdom has no record of it: ${plan.command}'s hooks did not report. Run: wisdom doctor`);
  if (reply) console.log(`\n${reply}`);
  if (session) {
    console.log(`\nRead what it did: wisdom glance ${session}`);
    const source = (await call(connection, '/resolve', { session }).catch(() => undefined))?.source;
    const later = resumeCommands(dataDir, plan.target?.harness ?? harnessByCommand[plan.command], session, path.resolve(plan.cwd ?? values.cwd ?? path.dirname(dataDir)), source);
    console.log(`Continue it: ${process.platform === 'win32' ? later.powershell : later.posix}`);
  }
  return 0;
}

/** A harness running in the background: what it prints (its answer), what it reports (its
 * log), its exit code, written last, and what to start, for the process that runs it. */
interface Output { reply: string; log: string; code: string; spec: string }

function runHarness(launch: Launch, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const child = spawn(launch.command, launch.args, { cwd, stdio: 'inherit', windowsHide: true, env });
  return new Promise((resolve, reject) => {
    child.once('error', reject); child.once('exit', code => resolve(code ?? 1));
  });
}

/** Start a harness in the background through `wisdom handoff-run`, in a process of its own that
 * is not this one's child: on Windows a terminal's Ctrl+C can end a command with every process
 * it started, detached or not (seen in VS Code's terminal). Started like the daemon, the harness
 * outlives this command, which only waits for its exit code. `env` is what Wisdom adds, never
 * the whole environment, since it is written to a file.
 */
async function runInBackground(launch: Launch, cwd: string, env: Record<string, string>, output: Output): Promise<number> {
  writeJson(output.spec, { command: launch.command, args: launch.args, cwd, env, reply: output.reply, log: output.log, code: output.code });
  startDetached([fileURLToPath(new URL('./cli.js', import.meta.url)), 'handoff-run', output.spec]);
  while (!fs.existsSync(output.code)) await new Promise(resolve => setTimeout(resolve, 250));
  return Number(fs.readFileSync(output.code, 'utf8'));
}

/** `wisdom handoff-run`: run one background harness, its output to files, then its exit code,
 * which the waiting `wisdom ask` reads. */
function runBackgroundHarness(specFile: string): Promise<void> {
  const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
  fs.rmSync(specFile, { force: true });
  const files = [fs.openSync(spec.reply, 'w'), fs.openSync(spec.log, 'w')];
  const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: { ...withoutCaller(process.env), ...spec.env }, stdio: ['ignore', ...files], windowsHide: true });
  files.forEach(file => fs.closeSync(file));
  return new Promise(resolve => {
    const done = (code: number, why?: string) => { if (why) fs.appendFileSync(spec.log, `${why}\n`); fs.writeFileSync(spec.code, String(code)); resolve(); };
    child.once('error', error => done(1, String(error))); child.once('exit', code => done(code ?? 1));
  });
}

// A reader that stops early (`| head`, `| Select-Object -First`) is not a failure.
process.stdout.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'EPIPE') process.exit(0); throw error; });

main().catch(error => { console.error(errorText(error)); process.exitCode = 1; });

/** Node's own message for an unknown option talks about positional arguments. */
function errorText(error: any): string {
  if (error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return `Unknown option ${/'([^']+)'/.exec(error.message)?.[1] ?? ''}. Run: wisdom --help`;
  return error instanceof Error ? error.message : String(error);
}

/** The model a guide of this person's is written with: the team file's in team mode, else
 * wisdom.yaml's, else Haiku. */
function guideModel(project: string): string {
  const { model } = guideSettings(readPolicy(project), project);
  return model === DEFAULT_MODEL ? 'Claude Haiku 5.5' : model;
}

/** `wisdom team trust`: show the commands the team file runs on this machine, and trust them
 * only on a yes. With no terminal to ask in, nothing is trusted. */
async function trustTeamCommands(project: string, dataDir: string): Promise<number> {
  const policy = readPolicy(project);
  // Read filter files are trusted by their exact content (src/read-filters/load.ts).
  const { companyFiles } = await import('./read-filters/load.js');
  const files = companyFiles(dataDir, project).filter(f => fs.existsSync(f.file)).map(f => ({ ...f, text: fs.readFileSync(f.file, 'utf8') }));
  if (!policy && !files.length) throw new Error(oldPolicyNote(project) ?? `This repository has no ${POLICY_FILE}, so it is in local mode and runs no team command.`);
  const commands = policyCommands(policy);
  if (!commands.length && !files.length) { console.log(`${POLICY_FILE} runs no command on this machine, so there is nothing to trust.`); return 0; }
  const fresh = commands.filter(command => !trusted(dataDir, command));
  const freshFiles = files.filter(f => !trusted(dataDir, f.text));
  if (!fresh.length && !freshFiles.length) {
    console.log(files.length ? `Every command and filter file here is trusted already:\n${[...commands, ...files.map(f => f.label)].map(line => `  ${line}`).join('\n')}`
      : `Every command ${POLICY_FILE} runs here is trusted already:\n${commands.map(command => `  ${command}`).join('\n')}`);
    return 0;
  }
  if (fresh.length) {
    console.log(`${POLICY_FILE} asks to run these on this machine, as you, through your shell:`);
    if (policy?.check && fresh.includes(policy.check)) console.log(`  check (on each session before your push sends it):\n    ${policy.check}`);
    if (policy?.guides?.command && fresh.includes(policy.guides.command)) console.log(`  guides.command (writes each commit's guide):\n    ${policy.guides.command}`);
    console.log('Anyone who can change that file can change these, so read them first. A script a command runs is not checked, only the command\'s text.');
  }
  if (freshFiles.length) {
    console.log('These read filters run in Wisdom\'s daemon, as you, on what agents read with wisdom open:');
    for (const f of freshFiles) console.log(`  ${f.label} (${f.text.split('\n').length} lines)`);
    console.log('Read each file first. Each is trusted by its exact content: if it changes, it stops running until you trust it again.');
  }
  if (!process.stdin.isTTY) { console.log('Nothing trusted: run wisdom team trust in a terminal, where it can ask you.'); return 1; }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try { answer = (await prompt.question('Trust them? [y/N] ')).trim().toLowerCase(); }
  finally { prompt.close(); }
  if (answer !== 'y' && answer !== 'yes') { console.log('Nothing trusted. They do not run here until you trust them.'); return 1; }
  trustCommands(dataDir, [...fresh, ...freshFiles.map(f => f.text)]);
  console.log('Trusted, by their exact text, on this machine only. If one changes, it stops running until you run wisdom team trust again.');
  return 0;
}

/** A pushed session as a person reads it before it is removed. */
const sessionLine = (s: TeamSession) => `  ${s.key}  ${[s.mine ? 'yours' : 'a teammate\'s', s.harness, s.startedAt && `started ${s.startedAt.slice(0, 10)}`, s.pushedAt && `pushed ${s.pushedAt.slice(0, 10)}`].filter(Boolean).join(', ')}`;

/** guide, check and team. Settings change files here; sharing asks the daemon, which holds
 * the recordings and teammates' copies. */
async function teamCommand(command: string, args: string[], values: { remote?: string; model?: boolean; ignore?: string[]; preview?: boolean; yes?: boolean }, dataDir: string): Promise<number> {
  const project = path.dirname(dataDir);
  const [action, session] = args;
  if (command === 'guide') {
    if (!action) throw new Error('Use: wisdom guide <commit> [--model] [--ignore "<session>: <reason>"], or wisdom guide model on|off. A commit\'s guide is shown by wisdom glance --commit <commit>.');
    if (action === 'on' || action === 'off') throw new Error(`wisdom guide ${action} is now: wisdom guide model ${action}. Every agent commit has a guide; this is only whether a model writes it.`);
    if (action === 'model' && (session === 'enable' || session === 'disable')) throw new Error(`wisdom guide model ${session} is now: wisdom guide model ${session === 'enable' ? 'on' : 'off'}`);
    if (action === 'model' && session !== 'on' && session !== 'off') throw new Error('Use: wisdom guide model on|off');
    if (action !== 'model' && session) throw new Error('Unexpected positional arguments');
    if (action === 'model' && (values.model || values.ignore)) throw new Error('--model and --ignore go with wisdom guide <commit>.');
    const team = !!readPolicy(project);
    if (action === 'model') {
      setModel(dataDir, session === 'on');
      if (team) {
        console.log(session === 'on' ? `Beta: a model writes the guides of your commits with agent work, reading their sessions back from where each commit was made (${guideModel(project)} through your Claude Code, unless wisdom-team.yaml names another writer). A push waits for guides still being written. Stop it with: wisdom guide model off`
          : 'No model writes your commit guides: Wisdom writes a plain one from each commit\'s record, naming the sessions behind it and where to start reading back in each. It costs nothing and does not say why. For one commit, before you push it: wisdom guide <commit> --model');
        return 0;
      }
      if (session === 'off') {
        const removed = removeHooks(project, LOCAL_HOOKS);
        console.log(`No model writes guides after your commits${removed.length ? '; Wisdom\'s post-commit hook is removed' : ''}. `
          + 'wisdom glance --commit still shows a plain guide built from the record, and wisdom guide <commit> --model writes a model guide on request.');
        return 0;
      }
      try {
        const { dir, chained } = installHooks(project, dataDir, LOCAL_HOOKS);
        console.log(`Beta: after each commit with agent work, a model now writes its guide (${guideModel(project)} through your Claude Code), reading its sessions since your previous commit. `
          + `Wisdom's post-commit hook is in ${dir}${chained.length ? ' (your own post-commit still runs first)' : ''}. `
          + 'Your commit messages are not changed, and nothing is pushed: guides stay in this clone\'s refs/wisdom. Stop it with: wisdom guide model off');
        return 0;
      } catch (error) {
        console.log(`The guide model is on, but the hook that starts it is not installed. ${error instanceof Error ? error.message : error}`);
        return 1;
      }
    }
    const record = await guideCommit(dataDir, action, { ...(values.model ? { model: true } : {}), ...(values.ignore ? { ignore: values.ignore } : {}) });
    const sha = record.commit.sha.slice(0, 12);
    console.log(`Guide written by ${writtenBy(record.guide!)} for ${sha} · ${record.guide!.problems.length ? `did not pass Wisdom's check: ${problemSummary(record.guide!.problems)}` : 'it passed Wisdom\'s check.'}`);
    console.log(`Kept in refs/wisdom/records/${record.commit.sha}${team ? ', and sent with your next push, when it becomes final if it passed. CI does not run for a guide alone: re-run the check after that push.' : ', on this machine only'}. Read it: wisdom glance --commit ${sha}`);
    return 0;
  }
  if (command === 'check') throw new Error('Use: wisdom team check --range <base>..<head>, in CI. A commit\'s guide is written and checked by itself after the commit.');
  if (action === 'trust') return trustTeamCommands(project, dataDir);
  if (action === 'hooks') throw new Error('wisdom team hooks is gone: in a team repo Wisdom\'s git hooks are always on, and any wisdom command puts them back if they go missing. wisdom disconnect removes them, and stops recording here.');
  const connection = await ensureDaemon(dataDir);
  if (action === 'push') {
    const result = await call(connection, '/team', { action: 'push', remote: values.remote });
    for (const s of result.sessions) console.log(`session ${s.id}: ${s.state}${s.heldBack ? ' (tried again at each push)' : ''}`);
    console.log(`${result.records} commit record${result.records === 1 ? '' : 's'}${result.links ? ` and ${result.links} commit link${result.links === 1 ? '' : 's'}` : ''} pushed to ${result.remote}.${result.recordRedactions ? ` ${result.recordRedactions} possible secret${result.recordRedactions === 1 ? '' : 's'} redacted in them first.` : ''}`);
    for (const line of pushNotes(result)) console.log(line[0].toUpperCase() + line.slice(1));
    if (result.linksFailed) console.log(`Commit links not sent: ${result.linksFailed}. They stay here and go with the next push.`);
    if (result.missing.length) { console.log(`Not on ${result.remote} yet, so reviewers cannot open them: ${result.missing.join(', ')}`); return 1; }
    console.log('Ready: every session these records name is on the remote.');
    return 0;
  }
  if (action === 'fetch') {
    const result = await call(connection, '/team', { action: 'fetch', remote: values.remote });
    console.log(`${result.imported.length} teammate session${result.imported.length === 1 ? '' : 's'} updated, ${result.removed.length} removed by the team's deletion list, ${result.records} commit records here.`);
    for (const kept of result.sharesKept ?? []) console.log(`The team deleted session ${kept.session}; your share ${kept.share} of it stays: wisdom import --remove ${kept.share}`);
    if (result.notRemoved) console.log(`${result.notRemoved} removed teammate cop${result.notRemoved === 1 ? 'y is' : 'ies are'} still on disk (a file was in use). Wisdom deletes ${result.notRemoved === 1 ? 'it' : 'them'} at the next team fetch or when it starts.`);
    return 0;
  }
  // This machine's copies of teammates' sessions only (policy 5.42), under the same confirmation.
  if (action === 'clean') {
    if (!session || args.length > 2) throw new Error('Use: wisdom team clean <branch|commit> [--preview] [--yes]');
    if (values.preview && values.yes) throw new Error('--preview deletes nothing, so it takes no --yes.');
    const plan: Cleaned = await call(connection, '/team', { action: 'clean', work: session, remote: values.remote, preview: true });
    for (const s of plan.sessions) console.log(sessionLine(s));
    for (const { key, why } of plan.kept) console.log(`  ${key}  stays: ${why}`);
    const count = plan.sessions.length, them = count === 1 ? 'it' : 'them';
    if (!count) { console.log(plan.kept.length ? 'Nothing to clean.' : `No teammate's session behind ${session} is on this machine.`); return 0; }
    console.log(`${count} teammate${count === 1 ? '\'s session' : 's\' sessions'} behind ${session} ${values.preview ? 'would go' : 'to remove'} from this machine only. The team's store keeps ${them}, and a wisdom team fetch whose branches still reach that work brings ${them} back.`);
    if (values.preview) return 0;
    const answer = await confirmDeletion(setupIO(), { trusted: agentsTrusted(settingsOrDefaults(project, true)), yes: values.yes,
      command: `wisdom team clean ${session}${values.remote ? ` --remote ${values.remote}` : ''}`, question: `Remove ${count === 1 ? 'this copy' : `these ${count} copies`} from this machine?` });
    if (answer !== 'yes') return answer === 'refused' ? 1 : 0;
    const result: Cleaned = await call(connection, '/team', { action: 'clean', work: session, remote: values.remote, sessions: plan.sessions.map(s => s.key) });
    console.log(`Removed ${result.sessions.length} teammate cop${result.sessions.length === 1 ? 'y' : 'ies'} from this machine.`);
    for (const { key, why } of result.kept) console.log(`  ${key}  stays: ${why}`);
    if (result.notRemoved) console.log(`${result.notRemoved} still on disk (a file was in use). Wisdom deletes ${result.notRemoved === 1 ? 'it' : 'them'} at the next team fetch or when it starts.`);
    return 0;
  }
  // Both remove sessions from the team's store for everyone: listed first, then confirmed as any
  // delete is (policy 3.7), so in manual mode an agent cannot run them.
  if (action === 'delete' || action === 'prune') {
    if (action === 'delete' && !session) throw new Error('Use: wisdom team delete <session> [--preview] [--yes]');
    if (action === 'prune' && session) throw new Error('Use: wisdom team prune [--preview] [--yes]');
    if (values.preview && values.yes) throw new Error('--preview deletes nothing, so it takes no --yes.');
    const io = setupIO();
    const remote = values.remote ? ` --remote ${values.remote}` : '';
    const listed: TeamSession[] = action === 'delete'
      ? [(await call(connection, '/team', { action: 'delete', session, remote: values.remote, preview: true })).session]
      : (await call(connection, '/team', { action: 'prune', remote: values.remote, preview: true })).sessions;
    if (!listed.length) { console.log('Nothing is older than the policy keeps.'); return 0; }
    for (const s of listed) console.log(sessionLine(s));
    const what = action === 'delete' ? 'this session' : `these ${listed.length === 1 ? 'session' : `${listed.length} sessions`}, older than the policy keeps`;
    console.log(`${action === 'delete' ? 'This session' : `${listed.length} pushed session${listed.length === 1 ? '' : 's'}`} ${values.preview ? 'would go' : 'to remove'} from the team's store for everyone, and onto the deletion list so no clone pushes ${listed.length === 1 ? 'it' : 'them'} back. Teammates' copies go at their next wisdom team fetch. Recordings on machines stay.`);
    if (values.preview) return 0;
    const answer = await confirmDeletion(io, { trusted: agentsTrusted(settingsOrDefaults(project, true)), yes: values.yes,
      command: `wisdom team ${action}${action === 'delete' ? ` ${session}` : ''}${remote}`, question: `Remove ${what} for the whole team? It cannot be undone.` });
    if (answer !== 'yes') return answer === 'refused' ? 1 : 0;
    if (action === 'delete') {
      const result = await call(connection, '/team', { action: 'delete', session: listed[0].key, remote: values.remote });
      console.log(`Deleted ${result.key} from the team remote and added it to the deletion list, so no clone pushes it back. Your own recording here is kept.`);
    } else {
      const result = await call(connection, '/team', { action: 'prune', remote: values.remote, sessions: listed.map(s => s.key) });
      console.log(result.removed.length ? `Removed ${result.removed.length} pushed session${result.removed.length === 1 ? '' : 's'} older than the policy keeps them.` : 'Nothing removed: none of them is older than the policy keeps any more.');
      if (!result.removed.length) return 0;
    }
    await afterRemoval(project, values.remote);
    return 0;
  }
  throw new Error('Use: wisdom team trust|sync on|off|push|fetch|clean <branch|commit>|delete <session>|prune|check|relink');
}
