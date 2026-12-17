import { EvidenceReader } from '../storage/evidence.js';
import { lastPoint, type CommitRecord, type IgnoredSession } from './commits.js';
import type { SessionStore } from '../storage/store.js';

/** A commit's items and the plain guide: what a commit's record says, in sentences, with no
 * model. The plain guide is written by the team-mode job unless a person turned the model on,
 * and in local mode it is built each time a commit is read (wisdom glance --commit), never
 * stored. Both read only the record and the request of each turn it cites, so the same record
 * gives the same text. */

/** The first sentence of every guide writer's prompt. The daemon recognises a session file
 * that starts with it as a writer's run, never a person's session (record/captures.ts). */
export const GUIDE_OPENING = 'You write a commit guide for the people who will review this commit.';

/** `steps`: indexes into the record's steps that made the item. */
export interface Item { key: string; label: string; recorded: boolean; steps: number[] }

/** Past this many items, pieces made by exactly the same steps become one item (live test 8.1:
 * one tool call made 2,000 files, and a guide of 2,000 items was never written in time). */
export const GROUP_AFTER = 30;
const LISTED_FILES = 8;

/** The items of a guide written before 0.6.2, kept so those guides are still checked as they were.
 * One item per piece of each file, or the whole file when it has no pieces. A commit with more
 * than GROUP_AFTER of them gets one item per set of steps that made two or more pieces, listing
 * their files; a piece made by steps no other piece shares keeps its own item. */
export function items(record: CommitRecord): Item[] {
  const each = pieceItems(record);
  if (each.length <= GROUP_AFTER) return each.map(({ item }) => item);
  const groups = new Map<string, typeof each>();
  for (const entry of each) {
    const signature = `${entry.item.recorded}:${[...entry.item.steps].sort((a, b) => a - b).join(',')}:${entry.why}`;
    (groups.get(signature) ?? groups.set(signature, []).get(signature)!).push(entry);
  }
  let n = 0;
  return [...groups.values()].map(members => {
    if (members.length === 1) return members[0].item;
    const files = [...new Set(members.map(member => member.path))];
    const shown = files.slice(0, LISTED_FILES).join(', ') + (files.length > LISTED_FILES ? `, and ${files.length - LISTED_FILES} more` : '');
    const { recorded, steps } = members[0].item;
    return { key: `group ${++n}: ${members.length} pieces in ${files.length} files`, recorded, steps,
      label: `${members[0].why} · ${shown}` };
  });
}

/** Every piece as its own item, with its file and what made it (the label without line counts). */
function pieceItems(record: CommitRecord): { item: Item; path: string; why: string }[] {
  const describe = (indexes: number[]) => {
    const by = new Map<string, string[]>();
    for (const k of indexes) {
      const step = record.steps[k];
      const list = by.get(step.session) ?? by.set(step.session, []).get(step.session)!;
      const label = step.attribution === 'observed-during-tool' ? step.position : `${step.position} (changed outside any recorded step)`;
      if (!list.includes(label)) list.push(label);
    }
    return [...by].map(([id, labels]) => `${labels.join(', ')} in session ${id.slice(0, 8)}`).join('; ');
  };
  return record.files.flatMap(file => {
    if (file.pieces) return file.pieces.map(piece => {
      const why = piece.steps.length ? describe(piece.steps) : 'not recorded';
      return { path: file.path, why: why + (piece.unexplained ? ' · partly not recorded' : ''),
        item: { key: `${file.path} ${piece.header}`, recorded: piece.steps.length > 0, steps: piece.steps,
          label: piece.steps.length ? why + (piece.unexplained ? ` · ${piece.unexplained} lines not recorded` : '') : 'not recorded' } };
    });
    const label = file.note === 'outside-project' ? 'outside this project' : file.note === 'not-watched' ? 'excluded from recording'
      : file.chain.length ? `whole file from ${describe(file.chain)}` : 'not recorded';
    return [{ path: file.path, why: label, item: { key: `${file.path} (${file.operation})`, label, recorded: file.chain.length > 0, steps: file.chain } }];
  });
}

// ---------- turns: what a guide is written about ----------

/** A step's turn: t3/c2 is in t3; a subagent's call is in a1; outside stays. A guide points to
 * turns, never to a single call (policy 6.13). */
export const turnOf = (position: string) => position.split('/')[0];

/** A session's first characters, enough to tell it from the commit's other sessions. */
export function shortId(record: CommitRecord, id: string): string {
  let length = 8;
  while (length < id.length && record.sessions.some(s => s.id !== id && s.id.startsWith(id.slice(0, length)))) length++;
  return id.slice(0, length);
}

/** Each piece of the commit, or a whole file without pieces, with the turns that made it. */
interface Part { path: string; turns: { session: string; turn: string; seen: boolean }[]; why: string; lines: number }
function parts(record: CommitRecord): Part[] {
  const turns = (indexes: number[]) => {
    const found: Part['turns'] = [];
    for (const k of indexes) {
      const step = record.steps[k], turn = turnOf(step.position), seen = step.attribution === 'observed-during-tool';
      const had = found.find(t => t.session === step.session && t.turn === turn);
      if (had) had.seen ||= seen; else found.push({ session: step.session, turn, seen });
    }
    return found;
  };
  return record.files.flatMap((file): Part[] => file.pieces
    ? file.pieces.map(piece => ({ path: file.path, turns: turns(piece.steps), why: 'not recorded', lines: piece.steps.length ? piece.unexplained : 0 }))
    : [{ path: file.path, turns: turns(file.chain), lines: 0,
        why: file.note === 'outside-project' ? 'outside this project' : file.note === 'not-watched' ? 'excluded from recording' : 'not recorded' }]);
}

const listed = (files: string[]) => {
  const each = [...new Set(files)];
  return each.slice(0, LISTED_FILES).join(', ') + (each.length > LISTED_FILES ? `, and ${each.length - LISTED_FILES} more` : '');
};
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface TurnItem { key: string; label: string; recorded: boolean; session?: string; turn?: string; seen?: boolean }

/** The items of a guide written from 0.6.2 to 0.10, kept so those guides are still checked as they
 * were: one per turn that made part of the commit, in the order of the commit's files, then one per
 * reason a part has no recording. A part only ignored sessions made is under "Not read" instead. */
export function turnItems(record: CommitRecord, ignored: IgnoredSession[] = []): TurnItem[] {
  const left = new Set(ignored.map(entry => entry.session));
  const made = new Map<string, TurnItem & { files: string[] }>();
  const none = new Map<string, string[]>();
  const partly: { path: string; lines: number }[] = [];
  for (const part of parts(record)) {
    if (!part.turns.length) (none.get(part.why) ?? none.set(part.why, []).get(part.why)!).push(part.path);
    else if (part.lines) partly.push(part);
    for (const { session, turn, seen } of part.turns) {
      if (left.has(session)) continue;
      const key = `${turn} in session ${shortId(record, session)}`;
      const item = made.get(key) ?? made.set(key, { key, label: '', recorded: true, session, turn, seen: false, files: [] }).get(key)!;
      item.seen ||= seen;
      item.files.push(part.path);
    }
  }
  const items: TurnItem[] = [...made.values()].map(({ files, ...item }) => ({ ...item,
    label: `${count(files.length, 'piece')} in ${listed(files)}${item.seen ? '' : ' · changed outside any recorded step'}` }));
  return [...items, ...unrecorded(none, partly)];
}

/** One item per reason a part of the commit has no recording, so none can disappear. */
function unrecorded(none: Map<string, string[]>, partly: { path: string; lines: number }[]): TurnItem[] {
  const items: TurnItem[] = [...none].map(([why, files]) => ({ key: why, recorded: false, label: `${count(files.length, 'piece')} in ${listed(files)}` }));
  if (partly.length) items.push({ key: 'partly not recorded', recorded: false,
    label: `${count(partly.reduce((sum, part) => sum + part.lines, 0), 'line')} in ${listed(partly.map(part => part.path))}` });
  return items;
}

/** A guide's items: one per session that made part of the commit, with its last point (policy 6.6),
 * then what has no recording. The writer, the plain guide and the check all use this list. */
export function sessionItems(record: CommitRecord, ignored: IgnoredSession[] = []): TurnItem[] {
  const left = new Set(ignored.map(entry => entry.session));
  const made = new Map<string, boolean>();
  const none = new Map<string, string[]>();
  const partly: { path: string; lines: number }[] = [];
  for (const part of parts(record)) {
    if (!part.turns.length) (none.get(part.why) ?? none.set(part.why, []).get(part.why)!).push(part.path);
    else if (part.lines) partly.push(part);
    for (const { session, seen } of part.turns) if (!left.has(session)) made.set(session, !!made.get(session) || seen);
  }
  return [...[...made].map(([id, seen]): TurnItem => {
    const session = record.sessions.find(s => s.id === id), point = session && lastPoint(session);
    return { key: `session ${shortId(record, id)}`, recorded: true, session: id, seen, ...(point ? { turn: `t${point}` } : {}),
      label: [session?.harness, point ? `last point t${point}` : 'no turn recorded', seen ? '' : 'changed outside any recorded step'].filter(Boolean).join(' · ') };
  }), ...unrecorded(none, partly)];
}

/** The line of one ignored session, with Wisdom's own count, up to the reason. */
export function notReadLine(record: CommitRecord, session: string): string {
  const all = parts(record);
  const by = all.filter(part => part.turns.some(t => t.session === session));
  const alone = by.filter(part => part.turns.every(t => t.session === session)).length;
  return `- ${shortId(record, session)} · worked on ${by.length} of ${count(all.length, 'piece')}, ${alone} of them alone`;
}

/** The section that says which sessions a guide leaves out. Wisdom writes it, never a model. */
export const notRead = (record: CommitRecord, ignored: IgnoredSession[]) => ignored.length
  ? ['', '## Not read', ...ignored.map(({ session, reason }) => `${notReadLine(record, session)} · "${reason}" (reason given with the command)`)].join('\n') + '\n' : '';

/** Sessions to leave out, as the command names them: "<session>: <reason>". Whole sessions only,
 * each with a reason, and one that made part of the commit must remain. */
export function readIgnored(record: CommitRecord, given: string[]): IgnoredSession[] {
  const ignored: IgnoredSession[] = [];
  for (const each of given) {
    const match = /^\s*([^\s:]+)\s*:\s*([^]*)$/.exec(each);
    const reason = match?.[2].replace(/\s+/g, ' ').trim();
    if (!match || !reason) throw new Error(`--ignore needs a session and a reason: --ignore "<session>: <reason>". It was given "${each}".`);
    const name = match[1];
    if (/[/\\]/.test(name) || /^t\d+$/.test(name)) throw new Error(`--ignore leaves out whole sessions, never a turn or a call ("${name}").`);
    if (reason.length > 300) throw new Error('The reason given with --ignore can be at most 300 characters.');
    const found = record.sessions.filter(s => s.id === name || (name.length >= 8 && s.id.startsWith(name)));
    const all = record.sessions.map(s => shortId(record, s.id)).join(', ');
    if (found.length !== 1) throw new Error(found.length ? `More than one session of this commit starts with ${name}.`
      : `${name} is not a session of this commit. Its sessions (8 or more characters): ${all}.`);
    if (ignored.some(entry => entry.session === found[0].id)) throw new Error(`${name} is ignored twice.`);
    ignored.push({ session: found[0].id, reason });
  }
  if (ignored.length && !sessionItems(record, ignored).some(item => item.recorded)) throw new Error('At least one session that made part of this commit must remain.');
  return ignored;
}

/** The person's request that opened a turn, by its position (t3 or t3/c2). */
export function turnRequest(store: SessionStore, id: string, position: string): string | undefined {
  const turn = /^t(\d+)/.exec(position)?.[1];
  if (!turn) return undefined;
  const inputs = store.database.records("capture_id=? AND type='input'", [id], 'ORDER BY seq').filter(r => !r.agentId && !r.internalAgent);
  const record = inputs[Number(turn) - 1];
  if (!record) return undefined;
  try { return JSON.parse(new EvidenceReader(store).read(record, 'data') ?? '{}').text; } catch { return undefined; }
}

/** Each session behind the commit and its last point there: where to start, and read back from. It
 * picks no turns, because the reasons are usually in the discussion before the one that made the code. */
export function plainGuide(record: CommitRecord, ignored: IgnoredSession[] = []): string {
  const out = ['## Summary', plainSummary(record), '', '## Sessions'];
  for (const lines of plainItems(record, ignored).values()) out.push(...lines);
  return out.join('\n') + '\n' + notRead(record, ignored);
}

/** What a filled item's paragraph starts with (guides.ts fillFromPlain), so a reader tells it from the model's. */
export const PLAIN_MARK = 'From the record, no model:';

/** How a guide's writer is shown: its name, and how many items it left to the record. */
export const writtenBy = (guide: { writer: string; filled?: number; items?: number }) =>
  guide.filled ? `${guide.writer} for ${guide.items! - guide.filled} of ${guide.items} items; ${guide.filled} from the record, no model` : guide.writer;

/** A guide's problems in one line: those of the same kind counted, with a few of their items
 * named, then the others, a few at a time. The full list stays in the record. */
export function problemSummary(problems: string[], examples = 3): string {
  const kinds: [RegExp, (n: number) => string][] = [
    [/^The item "- (.*)" is missing\.$/, n => `${n} ${n === 1 ? 'item' : 'items'} missing`],
    [/^(.*): nothing is written for it\.$/, n => `${n} ${n === 1 ? 'item' : 'items'} empty`],
    [/^(.*): made by a recorded step, but cites none\.$/, n => `${n} ${n === 1 ? 'item cites' : 'items cite'} no step`],
  ];
  const named = (keys: string[]) => keys.slice(0, examples).join(', ') + (keys.length > examples ? `, and ${keys.length - examples} more` : '');
  const parts: string[] = [];
  const counted = new Set<string>();
  for (const [pattern, say] of kinds) {
    const keys = problems.flatMap(problem => { const match = pattern.exec(problem); if (match) counted.add(problem); return match ? [match[1]] : []; });
    if (keys.length) parts.push(`${say(keys.length)} (${named(keys)})`);
  }
  const others = problems.filter(problem => !counted.has(problem)).map(problem => problem.replace(/\.+$/, ''));
  parts.push(...others.slice(0, examples));
  if (others.length > examples) parts.push(`and ${others.length - examples} more`);
  return parts.join('; ') + '.';
}

/** The plain guide's summary line. */
export const plainSummary = (record: CommitRecord) => `${record.commit.subject.split('\n')[0]}. Written by Wisdom from the commit's record, without a model: `
  + 'the sessions behind it, each with its last point, the last turn begun when the commit was made. It does not say why: everything before a last point is the history to read.';

/** Each item of the plain guide by its key: its `- key · label` line and its paragraph. A model's
 * guide that leaves items out has them filled from here (guides.ts fillFromPlain). */
export function plainItems(record: CommitRecord, ignored: IgnoredSession[] = []): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const item of sessionItems(record, ignored)) {
    out.set(item.key, [`- ${item.key} · ${item.label}`, !item.recorded ? '  No recording explains this.'
      : item.turn ? `  Start at [${item.turn} ${shortId(record, item.session!)}] and read back.` : '  It has no turn to start at: glance at the session.']);
  }
  return out;
}
