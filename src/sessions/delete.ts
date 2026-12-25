import { call } from '../service/client.js';
import type { Connection } from '../service/contract.js';
import type { SetupIO } from '../setup/setup.js';

/** `wisdom delete`: this project's own sessions, by name or by selector, deleted from this
 * machine through the daemon's `/delete` (the one Usage's delete uses), the project staying
 * connected. What goes is always listed first. Who may confirm is wisdom.yaml's `agents`
 * (policy 3.7): manual, the default, takes only an answer typed at a terminal; trusted also
 * takes `--yes`, so an agent can finish what its person asked for. Nothing here guesses who runs it.
 */
export interface DeleteAsk {
  /** Session names as glance gives them: an ID, or its first 8 characters or more. */
  names: string[];
  all?: boolean;
  /** Sessions with no turn. */
  empty?: boolean;
  /** Sessions last active before this day (YYYY-MM-DD, from local midnight). */
  before?: string;
  /** Sessions the team's store holds whole (team mode). */
  pushed?: boolean;
  /** List only. */
  preview?: boolean;
  yes?: boolean;
  /** Also the session's files in the agent's own home (its resume goes with them). */
  agentCopy?: boolean;
  remote?: string;
}

interface Session { captureId: string; harness: string; status: string; requests: number; lastObservedAt: string }
interface Plan { session: string; harness: string; recording: boolean; bytes: number; harnessCopyBytes: number;
  harnessCopy: string[]; outside: string[]; linked: { session: string; harness: string; kind: string }[] }
interface Refused { session: string; error: string }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const short = (id: string) => id.slice(0, 8);

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Local midnight of a calendar day, as glance --since reads one. */
export function dayStart(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const [year, month, date] = match ? match.slice(1).map(Number) : [NaN, NaN, NaN];
  const start = new Date(year, month - 1, date);
  if (!match || start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== date) {
    throw new Error(`--before ${day} is not a day of the calendar: use one such as 2026-11-30.`);
  }
  return start.toISOString();
}

/** The command as it was asked, for a person to run at a terminal. */
export function commandLine(ask: DeleteAsk): string {
  return ['wisdom delete', ...ask.names, ask.all && '--all', ask.empty && '--empty', ask.before && `--before ${ask.before}`,
    ask.pushed && '--pushed', ask.agentCopy && '--agent-copy', ask.remote && `--remote ${ask.remote}`].filter(Boolean).join(' ');
}

async function ownSessions(connection: Connection): Promise<Session[]> {
  const { projects } = await call(connection, '/view', { view: 'projects' });
  const views = await Promise.all(projects.map((project: { workspaceRoot: string }) =>
    call(connection, '/view', { view: 'project', workspaceRoot: project.workspaceRoot })));
  return views.flatMap(view => view.sessions);
}

/** The sessions asked for, each named once; with `skipped`, those a selector left out and why. */
async function choose(connection: Connection, ask: DeleteAsk): Promise<{ ids: string[]; skipped: string[]; sessions: Map<string, Session> }> {
  const selectors = ask.all || ask.empty || ask.before !== undefined || ask.pushed;
  if (!ask.names.length && !selectors) throw new Error('Use: wisdom delete <session>... | --all | --empty | --before YYYY-MM-DD | --pushed  [--preview] [--yes]');
  if (ask.names.length && selectors) throw new Error('Name sessions, or choose them with --all, --empty, --before or --pushed: not both.');
  const sessions = new Map((await ownSessions(connection)).map(session => [session.captureId, session]));
  if (ask.names.length) {
    const ids: string[] = [];
    for (const name of ask.names) {
      const found = await call(connection, '/resolve', { name });
      if (!found.captureId) throw new Error(`No recorded session matches ${name}: give its ID, or its first 8 characters or more. wisdom glance lists them.`);
      if (found.kind === 'share') throw new Error(`${name} is a share imported here, not your recording: wisdom import --remove ${found.captureId} takes it out.`);
      if (found.kind === 'fetched') throw new Error(`${name} is a teammate's session that wisdom team fetch brought. To take the copies behind finished work off this machine: wisdom team clean <branch|commit>. To remove it for the whole team: wisdom team delete.`);
      if (!ids.includes(found.captureId)) ids.push(found.captureId);
    }
    return { ids, skipped: [], sessions };
  }
  // Selectors narrow each other: --empty --before 2026-11-01 is empty sessions from before then.
  let chosen = [...sessions.values()];
  const skipped: string[] = [];
  const running = chosen.filter(session => session.status === 'recording');
  if (running.length) skipped.push(`${plural(running.length, 'session')} still recording, left out`);
  chosen = chosen.filter(session => session.status !== 'recording');
  if (ask.empty) chosen = chosen.filter(session => session.requests === 0);
  if (ask.before !== undefined) { const before = dayStart(ask.before); chosen = chosen.filter(session => session.lastObservedAt < before); }
  if (ask.pushed && chosen.length) {
    const { remote, sessions: held } = await call(connection, '/team', { action: 'pushed', sessions: chosen.map(session => session.captureId), remote: ask.remote });
    const part = chosen.filter(session => held[session.captureId] === 'part').length;
    const none = chosen.filter(session => held[session.captureId] === 'none').length;
    if (part) skipped.push(`${plural(part, 'session')} ${remote} holds only in part (an older version), left out: push first`);
    if (none) skipped.push(`${plural(none, 'session')} never pushed to ${remote}, left out`);
    chosen = chosen.filter(session => held[session.captureId] === 'all');
  }
  return { ids: chosen.map(session => session.captureId), skipped, sessions };
}

/** What each would remove; the daemon takes up to 1000 sessions a request. */
async function plans(connection: Connection, ids: string[]): Promise<(Plan | Refused)[]> {
  const out: (Plan | Refused)[] = [];
  for (let start = 0; start < ids.length; start += 1000) {
    out.push(...(await call(connection, '/delete', { sessions: ids.slice(start, start + 1000), preview: true })).results);
  }
  return out;
}

/** Who may confirm a deletion (policy 3.7), for every command that deletes: `wisdom delete`,
 * `wisdom team delete`, `wisdom team prune` and `wisdom team clean`. The list is already shown. `--yes` counts only
 * with `agents: trusted`; otherwise only an answer typed at a terminal does. `refused`: no one
 * could confirm, and `command` was printed for a person to run. */
export async function confirmDeletion(io: SetupIO, ask: { trusted: boolean; yes?: boolean; question: string; command: string }): Promise<'yes' | 'no' | 'refused'> {
  if (ask.yes) {
    if (!ask.trusted) {
      io.say(`Nothing deleted: --yes counts only with agents: trusted in wisdom.yaml. In manual mode, the default, a person confirms at a terminal: ${ask.command}`);
      return 'refused';
    }
    io.say('Confirmed with --yes, as agents: trusted in wisdom.yaml allows.');
    return 'yes';
  }
  const answer = await io.ask.yes(ask.question, false);
  if (answer === undefined) {
    io.say(`Nothing deleted: deleting needs a yes from a person at a terminal. Run there: ${ask.command}`);
    io.say('(For agents to confirm with --yes instead, a person sets agents: trusted in wisdom.yaml.)');
    return 'refused';
  }
  if (!answer) io.say('Nothing deleted.');
  return answer ? 'yes' : 'no';
}

/** Runs `wisdom delete`. `trusted`: wisdom.yaml's `agents: trusted`. Returns the exit code. */
export async function deleteCommand(connection: Connection, ask: DeleteAsk, trusted: boolean, io: SetupIO): Promise<number> {
  const { ids, skipped, sessions } = await choose(connection, ask);
  const all = await plans(connection, ids);
  const refused = all.filter((plan): plan is Refused => 'error' in plan);
  const recording = all.filter((plan): plan is Plan => !('error' in plan) && plan.recording);
  const ready = all.filter((plan): plan is Plan => !('error' in plan) && !plan.recording);

  const bytes = (plan: Plan) => plan.bytes + (ask.agentCopy ? plan.harnessCopyBytes : 0);
  for (const plan of ready) {
    const session = sessions.get(plan.session);
    const facts = [plan.harness, session ? plural(session.requests, 'turn') : undefined,
      session ? `last active ${session.lastObservedAt.slice(0, 10)}` : undefined, size(bytes(plan))].filter(Boolean).join(', ');
    io.say(`  ${plan.session}  ${facts}`);
    for (const link of plan.linked) io.say(`      linked to ${link.harness} session ${short(link.session)} (${link.kind}), still recording: it may still read this one`);
  }
  for (const plan of recording) io.say(`  ${plan.session}  still recording: not deleted (it can be once it ends)`);
  for (const plan of refused) io.say(`  ${plan.session}  not deleted: ${plan.error}`);
  for (const line of skipped) io.say(`  (${line})`);
  const failed = refused.length + recording.length > 0;
  if (!ready.length) { io.say('Nothing to delete.'); return failed && ask.names.length ? 1 : 0; }

  const total = ready.reduce((sum, plan) => sum + bytes(plan), 0);
  const copies = ready.filter(plan => plan.harnessCopy.length).length;
  io.say(`${plural(ready.length, 'session')}, ${size(total)}: ${ask.preview ? 'would go' : 'to delete'} from this machine for good. This project stays connected.`);
  if (copies && !ask.agentCopy) io.say(`Your agent keeps its own copy of ${plural(copies, 'session')} (its resume needs it); --agent-copy deletes that too.`);
  if (ask.preview) return 0;

  const answer = await confirmDeletion(io, { trusted, yes: ask.yes, command: commandLine(ask),
    question: `Delete ${ready.length === 1 ? 'this session' : `these ${ready.length} sessions`}? Sessions you have not pushed to a team cannot be brought back.` });
  if (answer !== 'yes') return answer === 'refused' ? 1 : 0;

  const done: { session: string; removed?: string[]; kept?: string[]; error?: string }[] = [];
  const chosen = ready.map(plan => plan.session);
  for (let start = 0; start < chosen.length; start += 1000) {
    done.push(...(await call(connection, '/delete', { sessions: chosen.slice(start, start + 1000), harnessCopy: !!ask.agentCopy })).results);
  }
  const deleted = done.filter(result => !result.error);
  for (const result of done.filter(result => result.error)) io.say(`  ${result.session}: not deleted: ${result.error}`);
  // What stays on purpose (the agent's own copy, unless asked; files outside Wisdom's reach, and
  // the agent's prompt-history lines, unless asked) is not a failure; anything else kept is.
  const onPurpose = new Set(ready.flatMap(plan => [...plan.outside, ...ask.agentCopy ? [] : plan.harnessCopy]));
  const kept = deleted.flatMap(result => result.kept ?? []).filter(file => !onPurpose.has(file) && !/ lines? of this session\)$/.test(file));
  for (const file of kept) io.say(`  could not remove ${file}`);
  io.say(`Deleted ${plural(deleted.length, 'session')}.${deleted.length < chosen.length ? ` ${chosen.length - deleted.length} could not be.` : ''}`);
  return deleted.length === chosen.length && !kept.length && !(failed && ask.names.length) ? 0 : 1;
}
