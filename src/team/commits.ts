import path from 'node:path';
import { applyPatch, diffArrays, parsePatch, reversePatch, structuredPatch } from 'diff';
import { hash } from '../storage/ledger.js';
import { EvidenceReader } from '../storage/evidence.js';
import { scope } from '../record/workspace.js';
import { adapter } from '../harnesses/index.js';
import { git, gitText } from './gitrefs.js';
import { commitData } from '../commit-data/index.js';
import type { LedgerRecord } from '../core/schema.js';
import type { SessionStore } from '../storage/store.js';

/** Which recorded steps made a commit, or the changes staged for one. Read-only: it asks git
 * for the files and follows the recorded file changes, by the hash of each file's whole
 * contents, from the file as it was before to the file as committed. A hash match is exact,
 * so a session is never linked because it touched the same file name, only because it
 * produced these bytes.
 */

export interface CommitInfo { sha: string; parent?: string; subject: string; committedAt: string; tree: string }

/** One piece of the commit (a hunk) and what produced it. `steps` are indexes into the
 * file's chain; `unexplained` counts its lines no recorded step accounts for. */
export interface Piece { header: string; steps: number[]; unexplained: number;
  /** The chain explains the file, but git's diff lines this hunk up differently: every step is listed. */
  byFile?: true }

export interface FileWork {
  path: string;
  operation: 'create' | 'modify' | 'delete';
  /** Why the file has no pieces: outside this project, excluded from recording, binary. */
  note?: 'outside-project' | 'not-watched' | 'binary';
  added: number; removed: number;
  /** The recorded changes, oldest first, that lead to the committed file. */
  chain: LedgerRecord[];
  /** The chain reaches back to the file as it was before the commit. */
  complete: boolean;
  /** Line-level pieces; absent when a step's patch is missing, so only the file is matched. */
  pieces?: Piece[];
  /** Why lines could not be matched, when `pieces` is absent but a chain exists. */
  lineGap?: string;
  /** Index by index with `chain`: the same edit seen during tool calls of other sessions, when
   * the recording cannot tell which of them made it. Each is listed too. */
  also?: LedgerRecord[][];
  /** Indexes into `chain`: steps that only put back content the file already had, or only
   * changed its line endings. The lines stay credited to the steps that wrote them. */
  restored?: number[];
}

/** Was this change made by an edit tool, whose input is the change itself? Such a call wrote the
 * lines, even lines the file had before. Any other step (a command, a change outside every call)
 * that brings earlier content back, as `git stash pop` does, restored it. */
function typed(store: SessionStore, change: LedgerRecord): boolean {
  if (!change.parentId) return false;
  const call = store.database.records('capture_id=? AND id=?', [change.captureId, change.parentId])[0];
  const harness = store.database.manifests().find(m => m.captureId === change.captureId)?.harness;
  if (!call?.toolName || !harness) return false;
  try { return adapter(harness).toolView(call.toolName) === 'patch'; } catch { return false; }
}

/** Does the tool call a change was seen during name this file, or hold a line the change added,
 * in its own input? A session waiting on a long command sees a teammate agent's edit too, but
 * its command does not mention it. */
function callNames(store: SessionStore, reader: EvidenceReader, change: LedgerRecord, file: string): boolean {
  if (!change.parentId) return false;
  const call = store.database.records('capture_id=? AND id=?', [change.captureId, change.parentId])[0];
  let input = '';
  try {
    const data = call ? reader.read(call, 'data') : undefined;
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'string') strings.push(value);
      else if (value && typeof value === 'object') for (const item of Object.values(value)) walk(item);
    };
    walk(data === undefined ? undefined : JSON.parse(data));
    input = strings.join('\n').replaceAll('\\', '/');
  } catch { return false; }
  if (!input) return false;
  if (input.includes(file) || input.includes(path.posix.basename(file))) return true;
  let patch: string | undefined;
  try { patch = reader.read(change, 'patch'); } catch { patch = undefined; }
  const added = (patch ?? '').split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1).trim()).filter(line => line.length >= 4);
  return added.some(line => input.includes(line));
}

/** What to read: a commit against its first parent, or the index against `parent` (HEAD). */
export interface Target { parent?: string; rev: string | 'index'; until: number }

/** Changes observed this long after the commit's time still count: git stores whole seconds. */
const SLACK_MS = 1_000;

/** The forms a file can have on disk: as git writes it to this checkout (line endings and
 * filters applied) and as stored. An agent can write either (a new file with LF line endings
 * where git checks out CRLF), and the recorder hashed what was on disk. Empty when the file
 * does not exist there. */
function forms(cwd: string, rev: string | undefined, file: string): Buffer[] {
  if (!rev) return [];
  const spec = rev === 'index' ? `:${file}` : `${rev}:${file}`;
  const found: Buffer[] = [];
  for (const args of [['cat-file', '--filters', spec], ['cat-file', 'blob', spec]]) {
    try { const bytes = git(cwd, args); if (!found.some(other => other.equals(bytes))) found.push(bytes); } catch { /* not there */ }
  }
  return found;
}

/** Text the way the recorder decides it: UTF-8 that round-trips and has no NUL byte. */
function text(bytes: Buffer | undefined): string | null {
  if (!bytes) return '';
  const value = bytes.toString('utf8');
  return !bytes.includes(0) && Buffer.from(value).equals(bytes) ? value : null;
}

const lines = (value: string) => value ? value.split(/(?<=\n)/) : [];
/** The text with every line ending as LF: git rewrites endings (core.autocrlf) without anyone changing a line. */
const sameEnds = (value: string) => value.replaceAll('\r\n', '\n');

export function readCommit(project: string, ref: string): CommitInfo {
  if (ref.startsWith('-')) throw new Error(`"${ref}" is not a commit.`);
  let out: string;
  try { out = git(project, ['log', '-1', '--format=%H%n%P%n%cI%n%T%n%s', `${ref}^{commit}`, '--']).toString('utf8'); }
  catch (error: any) {
    const reason = String(error?.stderr ?? error).trim().split('\n')[0];
    throw new Error(`git cannot read commit "${ref}" in ${project}: ${reason}`);
  }
  const [sha, parents, committedAt, tree, ...subject] = out.replace(/\n$/, '').split('\n');
  return { sha, parent: parents.split(' ').filter(Boolean)[0], committedAt, tree, subject: subject.join('\n') };
}

/** The recorded changes, oldest first, from one of the file's states `froms` to `to` (content
 * hashes; null is "no file"). Walks back from the newest change that produced `to`, each step
 * from a change that produced the one after it.
 *
 * Every session open in a project sees each edit, so one edit can have several sightings: the
 * same before and after, one after another in the file's history, however far apart in time (a
 * session running a long command sees an edit only when that command ends: live test 2.9). A
 * sighting during a tool call beats one outside any; among those, one whose call `named` the
 * file or the added text (its own input says so), then the earliest. When that still leaves
 * sightings in other sessions (none named it, or several did), they are kept in `also`, index
 * by index with `chain`, so the record lists every session rather than guessing one.
 *
 * `again`: `to` is itself one of `froms`, and the round trip that led back to it is wanted.
 */
export function chainOf(changes: LedgerRecord[], froms: (string | null)[], to: string | null,
  named?: (change: LedgerRecord) => boolean, again = false): { chain: LedgerRecord[]; complete: boolean; also?: LedgerRecord[][] } {
  const chain: LedgerRecord[] = [];
  const also: LedgerRecord[][] = [];
  const done = (complete: boolean) => also.some(list => list.length) ? { chain, complete, also } : { chain, complete };
  if (!again && froms.includes(to)) return done(true);
  let target = to;
  let bound = changes.length;
  while (bound > 0) {
    let i = bound - 1;
    while (i >= 0 && (changes[i].afterHash ?? null) !== target) i--;
    if (i < 0) break;
    const same = (r: LedgerRecord) => (r.afterHash ?? null) === target && (r.beforeHash ?? null) === (changes[i].beforeHash ?? null);
    let first = i;
    while (first > 0 && same(changes[first - 1])) first--;
    const group = changes.slice(first, i + 1);
    const during = group.filter(r => r.attribution === 'observed-during-tool');
    let pick: LedgerRecord, others: LedgerRecord[] = [];
    if (!during.length) pick = group.at(-1)!;
    else {
      const naming = named ? during.filter(named) : [];
      const pool = naming.length ? naming : during;
      pick = pool[0];
      const sessions = new Set([pick.captureId]);
      for (const r of pool) if (!sessions.has(r.captureId)) { sessions.add(r.captureId); others.push(r); }
    }
    chain.unshift(pick);
    also.unshift(others);
    target = pick.beforeHash ?? null;
    bound = first;
    if (froms.includes(target)) return done(true);
  }
  return done(false);
}

/** The file's text before the first step and after each one, rebuilt backwards from the
 * committed file by undoing each recorded patch; undefined when a patch does not undo. */
function textsOf(patches: string[], committed: string): string[] | undefined {
  const states = [committed];
  for (let k = patches.length - 1; k >= 0; k--) {
    const [patch] = parsePatch(patches[k]);
    const before = applyPatch(states[0], reversePatch(patch));
    if (before === false) return undefined;
    states.unshift(before);
  }
  return states;
}

/** For each step, the earlier state it only put back (an index into `states`), if any. A step
 * that changes nothing but line endings puts back the state right before it. */
function restores(states: string[], isTyped: (k: number) => boolean): (number | undefined)[] {
  return states.slice(1).map((state, k) => {
    if (state === states[k]) return k;
    for (let j = k; j >= 0; j--) if (state === states[j]) return isTyped(k) ? undefined : j;
    return undefined;
  });
}

/** Each line of the committed file, and of the base, tied to the step that wrote or removed
 * it. A step that only put back an earlier state (`back`) leaves every line as that state had it. */
function blame(states: string[], back: (number | undefined)[]) {
  let origin: (number | 'base')[] = lines(states[0]).map(() => 'base' as const);
  // The base line each current line came from, so a base line's removal can be found.
  let baseIndex: (number | undefined)[] = origin.map((_, i) => i);
  let removedBy = new Map<number, number>();
  const kept = [{ origin, baseIndex, removedBy }];
  for (let k = 0; k + 1 < states.length; k++) {
    const to = back[k];
    if (to !== undefined) { ({ origin, baseIndex, removedBy } = kept[to]); kept.push(kept[to]); continue; }
    removedBy = new Map(removedBy);
    const next: typeof origin = [], nextBase: typeof baseIndex = [];
    let at = 0;
    for (const part of diffArrays(lines(states[k]), lines(states[k + 1]))) {
      const count = part.value.length;
      if (part.added) { for (let n = 0; n < count; n++) { next.push(k); nextBase.push(undefined); } continue; }
      if (part.removed) {
        for (let n = 0; n < count; n++) { const b = baseIndex[at + n]; if (b !== undefined) removedBy.set(b, k); }
      } else for (let n = 0; n < count; n++) { next.push(origin[at + n]); nextBase.push(baseIndex[at + n]); }
      at += count;
    }
    origin = next; baseIndex = nextBase;
    kept.push({ origin, baseIndex, removedBy });
  }
  return { origin, removedBy };
}

function excluded(file: string, excludedPaths: string[]): boolean {
  const parts = file.split('/');
  return parts.some(part => scope.excludedDirectories.includes(part))
    || excludedPaths.some(prefix => file === prefix || file.startsWith(prefix + '/'));
}

/** Each changed file of a commit or of the index, with the recorded steps that made it.
 * `project` is the folder Wisdom records; files elsewhere in the repository are listed as such. */
export function workFor(store: SessionStore, version: number, project: string, target: Target): FileWork[] {
  const prefix = git(project, ['rev-parse', '--show-prefix']).toString('utf8').trim();
  const listing = git(project, target.rev === 'index'
    ? ['diff', '--cached', '-z', '--no-renames', '--name-status', ...(target.parent ? [target.parent] : ['--root'])]
    : target.parent ? ['diff-tree', '-r', '-z', '--no-renames', '--name-status', target.parent, target.rev]
    : ['diff-tree', '-r', '-z', '--no-renames', '--name-status', '--root', '--no-commit-id', target.rev]).toString('utf8').split('\0').filter(Boolean);
  const manifests = store.database.manifests();
  const excludedPaths = [...new Set(manifests.flatMap(m => m.scope?.excludedPaths ?? []))];
  const reader = new EvidenceReader(store);
  const files: FileWork[] = [];

  for (let i = 0; i + 1 < listing.length; i += 2) {
    const status = listing[i], repoPath = listing[i + 1];
    const operation = status === 'A' ? 'create' : status === 'D' ? 'delete' : 'modify';
    const work: FileWork = { path: repoPath, operation, added: 0, removed: 0, chain: [], complete: false };
    files.push(work);
    if (prefix && !repoPath.startsWith(prefix)) { work.note = 'outside-project'; continue; }
    const file = repoPath.slice(prefix.length);
    work.path = file;
    const befores = forms(project, target.parent, repoPath);
    const afters = operation === 'delete' ? [] : forms(project, target.rev, repoPath);
    const changes = excluded(file, excludedPaths) ? [] : store.database.records(`type='file_change' AND path=? AND revision<=?`, [file, version])
      .filter(r => Date.parse(r.observedAt) <= target.until + SLACK_MS)
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.seq - b.seq);
    // The committed form the recording reached; a complete chain beats a longer one.
    const fromHashes = befores.length ? befores.map(bytes => hash(bytes)) : [null];
    const named = (change: LedgerRecord) => callNames(store, reader, change, file);
    let pick = 0, found = chainOf(changes, fromHashes, afters.length ? hash(afters[0]) : null, named);
    for (let k = 1; k < afters.length; k++) {
      const other = chainOf(changes, fromHashes, hash(afters[k]), named);
      if (other.complete && !found.complete || other.complete === found.complete && other.chain.length > found.chain.length) { found = other; pick = k; }
    }
    const { chain, complete, also } = found;
    const after = afters[pick];
    // The parent in the form the chain starts from, else in the same form as the commit.
    const start = complete ? chain[0]?.beforeHash ?? (after ? hash(after) : null) : undefined;
    let before = befores.find(bytes => hash(bytes) === start) ?? befores[Math.min(pick, befores.length - 1)];
    // The same lines in the commit's own form, so endings git rewrote are not shown as changes.
    const alike = befores[Math.min(pick, befores.length - 1)];
    if (alike !== before && sameEnds(text(alike) ?? '') === sameEnds(text(before) ?? '')) before = alike;
    const beforeText = text(before), afterText = text(after);
    if (beforeText !== null && afterText !== null) {
      const diff = structuredPatch('a', 'b', beforeText, afterText, '', '', { context: 0 });
      for (const hunk of diff.hunks) for (const line of hunk.lines) {
        if (line.startsWith('+')) work.added++; else if (line.startsWith('-')) work.removed++;
      }
    } else work.note = 'binary';
    if (excluded(file, excludedPaths)) { work.note = 'not-watched'; continue; }
    work.chain = chain; work.complete = complete;
    if (also) work.also = also;
    if (work.note === 'binary' || !chain.length) continue;

    const patchesOf = (steps: LedgerRecord[]): string[] | undefined => {
      const patches: string[] = [];
      for (const step of steps) {
        let patch: string | undefined;
        try { patch = reader.read(step, 'patch'); } catch { patch = undefined; }
        if (patch === undefined) return undefined;
        patches.push(patch);
      }
      return patches;
    };
    const patches = patchesOf(chain);
    if (!patches) { work.lineGap = 'a recorded patch is missing, so lines are matched by file only'; continue; }
    let exact = textsOf(patches, afterText!);
    if (!exact) { work.lineGap = 'the recorded patches do not rebuild the file, so lines are matched by file only'; continue; }
    let states = exact.map(sameEnds);
    const isTyped = new Map<string, boolean>();
    const typedStep = (k: number) => {
      const step = work.chain[k];
      return isTyped.get(step.id) ?? isTyped.set(step.id, typed(store, step)).get(step.id)!;
    };
    // The chain starts where the file last equalled the parent. When a step in it put back work
    // from before that (a stash taken out in one call and popped in a later one), the round trip
    // belongs to the chain: without it the steps that wrote the lines would be lost.
    let since: number | undefined;
    while (complete && work.chain.some((_, k) => !typedStep(k))) {
      // Neighbouring sightings of the first step are that same step, as in chainOf.
      const start = work.chain[0];
      let bound = changes.indexOf(start);
      while (bound > 0 && (changes[bound - 1].beforeHash ?? null) === (start.beforeHash ?? null) && (changes[bound - 1].afterHash ?? null) === (start.afterHash ?? null)) bound--;
      // Not before the file's last commit: that work is in an earlier commit, or was taken back by one.
      since ??= lastCommitted(project, target.parent, file) + SLACK_MS;
      const earlier = changes.slice(0, bound).filter(r => Date.parse(r.observedAt) > since!);
      const trip = chainOf(earlier, fromHashes, start.beforeHash ?? null, named, true);
      if (!trip.complete || !trip.chain.length) break;
      const all = [...trip.chain, ...work.chain];
      const allPatches = patchesOf(all);
      const longer = allPatches && textsOf(allPatches, afterText!);
      if (!longer) break;
      const ends = longer.map(sameEnds);
      const at = trip.chain.length;
      const inside = new Set(ends.slice(1, at).filter(state => state !== ends[0]));
      if (!work.chain.some((_, k) => !typedStep(k) && inside.has(ends[at + k + 1]))) break;
      if (work.also || trip.also) work.also = [...trip.also ?? trip.chain.map(() => []), ...work.also ?? work.chain.map(() => [])];
      work.chain = all; exact = longer; states = ends;
    }
    const back = restores(states, typedStep);
    const traced = blame(states, back);
    // With endings counted: for a commit that really changes them.
    let strict: ReturnType<typeof blame> | undefined;

    work.pieces = [];
    for (const hunk of structuredPatch('a', 'b', beforeText!, afterText!, '', '', { context: 0 }).hunks) {
      const steps = new Set<number>();
      let unexplained = 0;
      const newFrom = hunk.newLines ? hunk.newStart - 1 : hunk.newStart;
      const oldFrom = hunk.oldLines ? hunk.oldStart - 1 : hunk.oldStart;
      // With a complete chain the base is the parent's file, so a line the chain carried over
      // unchanged is not new work: git's diff and the chain only lined repeated lines up differently.
      for (let n = 0; n < hunk.newLines; n++) {
        const origin = traced.origin[newFrom + n];
        if (typeof origin === 'number') steps.add(origin); else if (!complete) unexplained++;
      }
      for (let n = 0; n < hunk.oldLines; n++) {
        // Only a chain that starts at the parent's file can say who removed a parent line.
        const step = complete ? traced.removedBy.get(oldFrom + n) : undefined;
        if (step !== undefined) steps.add(step); else if (!complete) unexplained++;
      }
      if (!steps.size && !unexplained) {
        strict ??= blame(exact, exact.slice(1).map(() => undefined));
        for (let n = 0; n < hunk.newLines; n++) { const origin = strict.origin[newFrom + n]; if (typeof origin === 'number') steps.add(origin); }
        for (let n = 0; n < hunk.oldLines; n++) { const step = complete ? strict.removedBy.get(oldFrom + n) : undefined; if (step !== undefined) steps.add(step); }
      }
      const byFile = !steps.size && !unexplained;
      // Git's numbering, so the header matches `git show`: an empty range names the line before it.
      const range = (start: number, count: number) => `${count ? start : start - 1},${count}`;
      work.pieces.push({ header: `@@ -${range(hunk.oldStart, hunk.oldLines)} +${range(hunk.newStart, hunk.newLines)} @@`,
        steps: byFile ? work.chain.map((_, k) => k) : [...steps].sort((a, b) => a - b), unexplained, byFile: byFile || undefined });
    }
    const cited = new Set(work.pieces.flatMap(piece => piece.steps));
    const restored = back.flatMap((to, k) => to !== undefined && !cited.has(k) ? [k] : []);
    if (restored.length) work.restored = restored;
  }
  return files;
}

/** When the file was last changed by a commit at or before `rev`; 0 when none did. */
function lastCommitted(project: string, rev: string | undefined, file: string): number {
  if (!rev) return 0;
  try { return Date.parse(gitText(project, ['log', '-1', '--format=%cI', rev, '--', file])) || 0; } catch { return 0; }
}

/** The project a data folder belongs to: `.wisdom/` sits in it. */
export function projectOf(store: SessionStore): string {
  return path.dirname(store.dataDir);
}

// ---------- the stored record ----------

/** One recorded step a piece cites, with what protects it: the change's file hashes and its
 * patch's hash. A reader checks these against the session it has, step by step, so trimming
 * or redacting one turn later flags only the commits that point at that turn. */
export interface RecordStep { session: string; position: string; attribution?: string; before: string | null; after: string | null; patch?: string }
export interface RecordPiece { header: string; steps: number[]; unexplained: number; byFile?: true }
export interface RecordFile {
  path: string; operation: FileWork['operation']; note?: FileWork['note']; added: number; removed: number;
  complete: boolean; lineGap?: string;
  /** Indexes into `steps`: the file's chain, oldest first. */
  chain: number[];
  pieces?: RecordPiece[];
  /** Indexes into `steps`: steps that only put content back or changed line endings, so no piece
   * cites them. Absent when there are none, and on records kept before 0.6.2. */
  restored?: number[];
}
export interface RecordSession { id: string; harness: string; recorder?: string; positions: string[];
  /** The session's turns inside the record's window, first and last (t4–t9 is [4, 9]): what the
   * guide writer may read. Its own steps are always inside, even when they came earlier. */
  turns?: [number, number] }
/** The stretch of work a commit's guide covers: from this person's previous commit on this
 * branch (the newest earlier commit this data folder kept a record of, so never a pulled one)
 * up to this commit. With no such commit, `since` is absent and the sessions are read from
 * their start. */
export interface RecordWindow { since?: { commit: string; at: string }; until: string }
/** A session left out of a guide (wisdom guide --ignore), and the reason given with the command. */
export interface IgnoredSession { session: string; reason: string }
/** A guide points reviewers to the turns that made a commit: plain, from the record, or written by
 * a model. It is derived, never evidence: Wisdom checks that it covers every item and that each
 * citation exists, and keeps what that check found. */
export interface RecordGuide { text: string; writtenAt: string; writer: string; problems: string[]; derived: true;
  /** The git name of the person whose machine wrote it, in team mode: git does not verify it. */
  by?: string;
  /** How long the writer ran, and what it cost when it says (Claude Code does). */
  seconds?: number; costUsd?: number;
  /** Of `items` the commit's guide answers, how many the model left out and Wisdom filled from
   * the plain guide (guides.ts fillFromPlain). Absent when the model answered them all. */
  filled?: number; items?: number;
  /** Sessions it leaves out. Wisdom lists them in the guide, and they are pushed like any other. */
  ignored?: IgnoredSession[] }

/** Kept in `refs/wisdom/records/<commit>` (record.json), made when the commit is noticed. */
export interface CommitRecord {
  kind: 'wisdom-commit-record'; version: 1;
  commit: CommitInfo;
  /** `commit` when kept at commit time; `later` when kept afterwards because the job after the
   * commit did not finish (pre-push, `wisdom guide <commit>`, the daemon's retry); `now` when
   * worked out on request and never stored. */
  made: 'commit' | 'later' | 'now';
  madeAt: string; wisdomVersion: string; recorder?: string;
  /** The `Wisdom-Record:` line in the commit's message. It survives what changes the hash
   * (amend, rebase, a squash merge on the server), so a reader can find this record again. */
  recordId?: string;
  /** `git patch-id --stable` of the commit when the record was kept: lets `wisdom team relink`
   * find this record from a rewritten copy of the commit (the same change on a new base) even
   * where the original commit is gone, as on a CI runner. Absent on records kept before commit links. */
  patchId?: string;
  steps: RecordStep[];
  files: RecordFile[];
  sessions: RecordSession[];
  /** What the guide covers; set on records kept at commit time. */
  window?: RecordWindow;
  guide?: RecordGuide;
  /** Why there is no guide, when its writer failed or was not there. */
  guideMissing?: string;
}

/** Where the guide's window starts: the newest commit before this one, following the branch's
 * first parents, whose record this data folder (`recorder`) kept. A pulled commit has no such
 * record here, so the window never reaches back into a teammate's work. */
export function windowStart(project: string, recorder: string, parent: string | undefined): RecordWindow['since'] {
  if (!parent) return undefined;
  const records = commitData(project).records;
  const kept = new Set(records.list('own').keys());
  if (!kept.size) return undefined;
  for (const sha of gitText(project, ['rev-list', '--first-parent', '--max-count=1000', parent]).split('\n')) {
    if (!kept.has(sha)) continue;
    let found: CommitRecord | undefined;
    try { found = JSON.parse(records.read('own', sha)?.toString('utf8') ?? 'null') ?? undefined; } catch { found = undefined; }
    if (found?.recorder === recorder) return { commit: sha, at: found.commit.committedAt };
  }
  return undefined;
}

/** A session's turns inside the window: from the turn under way when the window opened to the
 * last turn begun by the commit, widened to hold the steps the record cites. */
export function windowTurns(store: SessionStore, id: string, since: number | undefined, until: number, positions: string[]): [number, number] | undefined {
  const starts = store.database.records("capture_id=? AND type='input'", [id], 'ORDER BY seq')
    .filter(r => !r.agentId && !r.internalAgent).map(r => Date.parse(r.observedAt));
  if (!starts.length) return undefined;
  let from = since === undefined ? 1 : Math.max(1, starts.findLastIndex(at => at <= since) + 1);
  let to = Math.max(1, starts.findLastIndex(at => at <= until + SLACK_MS) + 1);
  for (const position of positions) {
    const turn = Number(/^t(\d+)/.exec(position)?.[1]);
    if (turn) { from = Math.min(from, turn); to = Math.max(to, turn); }
  }
  return [from, Math.max(from, to)];
}

/** Recorded steps an agent's tool call made: what makes a commit "agent work". */
export const agentWork = (record: CommitRecord) => record.steps.some(step => step.attribution === 'observed-during-tool');

/** Does the record account for the whole commit? False when some changed piece has no recorded
 * step, or none has: the recording it was built from did not see all the work, so the commits a
 * link says it came from may (a teammate's rebase or squash). Files outside the project or
 * excluded from recording do not count against a record that has steps. */
export const explainsAll = (record: CommitRecord) => record.steps.length > 0 && record.files.every(file =>
  file.note === 'outside-project' || file.note === 'not-watched'
  || (file.pieces ? file.pieces.every(piece => piece.steps.length > 0 && !piece.unexplained) : file.chain.length > 0 && file.complete));

/** The record for these files. `position` places a recorded change in its session. */
export function toRecord(files: FileWork[], position: (record: LedgerRecord) => string, harnessOf: (id: string) => string,
  base: Omit<CommitRecord, 'kind' | 'version' | 'steps' | 'files' | 'sessions'>): CommitRecord {
  const steps: RecordStep[] = [];
  const index = new Map<string, number>();
  const sessions = new Map<string, RecordSession>();
  const step = (record: LedgerRecord): number => {
    const known = index.get(record.id);
    if (known !== undefined) return known;
    const at = position(record);
    steps.push({ session: record.captureId, position: at, attribution: record.attribution, before: record.beforeHash ?? null, after: record.afterHash ?? null, patch: record.patchRef });
    index.set(record.id, steps.length - 1);
    const session = sessions.get(record.captureId) ?? sessions.set(record.captureId, { id: record.captureId, harness: harnessOf(record.captureId), recorder: base.recorder, positions: [] }).get(record.captureId)!;
    if (!session.positions.includes(at)) session.positions.push(at);
    return steps.length - 1;
  };
  const recordFiles = files.map(file => {
    const chain = file.chain.map(step);
    const withAlso = [...new Set(file.chain.flatMap((record, k) => [chain[k], ...(file.also?.[k] ?? []).map(step)]))];
    return { path: file.path, operation: file.operation, note: file.note, added: file.added, removed: file.removed, complete: file.complete,
      lineGap: file.lineGap, chain: withAlso,
      pieces: file.pieces?.map(piece => ({ header: piece.header,
        steps: [...new Set(piece.steps.flatMap(k => [chain[k], ...(file.also?.[k] ?? []).map(step)]))], unexplained: piece.unexplained, byFile: piece.byFile })),
      restored: file.restored?.map(k => chain[k]) };
  });
  return { kind: 'wisdom-commit-record', version: 1, ...base, steps, files: recordFiles, sessions: [...sessions.values()] };
}
