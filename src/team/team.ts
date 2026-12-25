import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { draftFrom, writeShare, type Exported } from '../share/share.js';
import { view } from '../read/views.js';
import { explainsAll, projectOf, type CommitRecord, type RecordGuide } from './commits.js';
import { checkRecord } from '../commit-rules/check.js';
import { passed, settleFinal, settleRecord, type Stored } from '../commit-rules/records.js';
import { gitError, gitIdentity, gitText, oldPolicyNote, readPolicy, recordIds, recordRef, recorderId, recorderIn, teamCommit, refExists, refSafe, sessionRef, trusted, type Policy } from './gitrefs.js';
import { addedTo, carriedRecords, followLinks, linkWords, loadLinks, readLink } from './links.js';
import { writeJson } from '../storage/ledger.js';
import { commitData } from '../commit-data/index.js';
import { versionHere } from '../commit-data/git-refs.js';
import { SendFailed, teamRemote, type TeamIndex, type TeamItem, type TeamRemote, type Versioned } from './team-store/index.js';
import { redactSecrets, scanSecrets } from '../share/secrets.js';
import type { SessionStore } from '../storage/store.js';
import { teamImportsFile } from '../core/paths.js';
import type { SharedLibrary } from '../share/shared.js';

/** Team mode: sessions and commit records travel through the team's own git remote as hidden
 * refs, never a branch and never to Wisdom. Sessions go first, then the records that point to
 * them, so a record never names a session the remote lacks. Every session goes through the
 * share export, its secrets always redacted (no one is there to ask), never the raw `.wisdom/`
 * folder and never logins. Each push adds a version on top of the last, fast-forward only.
 */

export const FETCHED = 'refs/wisdom/fetched/sessions/';

interface Deleted { key: string; deletedAt: string; reason: 'deleted' | 'retention' }

export function policyOrThrow(project: string): Policy {
  const policy = readPolicy(project);
  if (!policy) throw new Error(oldPolicyNote(project)
    ?? 'This repository has no wisdom-team.yaml, so Wisdom is in local mode: nothing is pushed. An admin starts team mode with: wisdom connect');
  return policy;
}

/** The team's store for this repository (team-store/), and what it holds now. */
export async function teamIndex(project: string, policy: Policy, remoteName?: string): Promise<{ remote: TeamRemote; index: TeamIndex }> {
  const remote = await teamRemote(project, policy, remoteName);
  return { remote, index: await remote.index() };
}

/** Why a send or a fetch failed, in the store's own words. */
const reason = (error: unknown) => error instanceof SendFailed ? error.reason : gitError(error);

export function readDeleted(project: string): Deleted[] {
  const bytes = commitData(project).deletions.read();
  try { return bytes ? JSON.parse(bytes.toString('utf8')) : []; } catch { return []; }
}

// ---------- records: the remote's copies and this clone's own ----------

/** A guide that passed its check. Once pushed it is final (policy 6.12): nothing replaces it. */
export { passed };

function recordAt(project: string, sha: string | undefined): CommitRecord | undefined {
  const bytes = sha ? commitData(project).records.at(sha) : undefined;
  try { return bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined; } catch { return undefined; }
}

/** The final guide of a commit, as this clone last saw the remote. */
export function finalGuide(project: string, commit: string): RecordGuide | undefined {
  const records = commitData(project).records;
  return (['final', 'team'] as const).map(scope => {
    const bytes = records.read(scope, commit);
    try { return bytes ? (JSON.parse(bytes.toString('utf8')) as CommitRecord).guide : undefined; } catch { return undefined; }
  }).find(passed);
}

/** Run a fetch that brings the remote's records beside this clone's own (FETCHED_RECORDS), then
 * settle each commit asked about (all of them when `commits` is not given):
 *
 *   no record of its own here         take the remote's
 *   the remote's has a final guide    take the remote's; a guide written here is dropped (`lost`)
 *   the remote's builds on this one   take the remote's
 *   this one builds on the remote's   keep it: the next push sends it
 *   both changed                      this one's passing guide on top of the remote's, else the remote's
 *
 * A record whose guide was final here already and reads differently on the remote now was changed
 * by something other than Wisdom: the copy seen first (FINAL_RECORDS) stays, here and beside
 * (changedOnRemote). */
async function bringRecords(project: string, fetch: () => Promise<unknown>, commits?: Iterable<string>, lost: string[] = []): Promise<void> {
  const records = commitData(project).records;
  const before = records.list('team'), finals = records.list('final');
  await fetch();
  const theirs = records.list('team');
  const ours = records.list('own');
  const changes: Parameters<typeof records.apply>[0] = [];
  // Each version is read once, and only when the rules ask for it (commit-rules/records.ts).
  const stored = (version: string | undefined): Stored | undefined => {
    if (!version) return undefined;
    let bytes: Buffer | undefined | null = null, record: CommitRecord | undefined | null = null;
    return { version,
      bytes: () => bytes === null ? (bytes = records.at(version)) : bytes,
      record: () => record === null ? (record = recordAt(project, version)) : record };
  };
  for (const commit of commits ?? [...theirs.keys()]) {
    const theirVersion = theirs.get(commit);
    if (!theirVersion) continue;
    const final = finals.get(commit);
    const settled = settleFinal(stored(final ?? before.get(commit)), stored(theirVersion)!, final);
    const their = settled.stands.version;
    if (settled.restore) changes.push({ scope: 'team', commit, version: their, old: theirVersion });
    if (settled.final) changes.push({ scope: 'final', commit, version: their, old: final });
    const our = ours.get(commit);
    const settle = settleRecord(stored(our), settled.stands, (a, b) => records.descends(a, b));
    if (settle.do === 'keep') continue;
    if (settle.do === 'take') {
      changes.push({ scope: 'own', commit, version: their, ...(our ? { old: our } : {}) });
      if (settle.guideLost) lost.push(commit);
    } else changes.push({ scope: 'own', commit, old: our, version: records.write(JSON.stringify(settle.record, null, 2) + '\n', `wisdom record for ${commit}`, their) });
  }
  records.apply(changes);
}

/** Commits whose record on the remote no longer reads as this clone first saw its final guide
 * (see bringRecords), after a fetch of them. */
function changedOnRemote(project: string, index: TeamIndex, commits: Iterable<string>): string[] {
  const finals = commitData(project).records.list('final');
  return [...commits].filter(commit => {
    const seen = finals.get(commit), now = index.get({ kind: 'record', id: commit });
    return !!seen && !!now && seen !== now;
  });
}

/** Bring the deletion list and all the team's sessions, records and links here: only for what
 * is about the whole team (`wisdom team delete`, `prune`, the team's Commits build). Everything
 * else brings only what is in question (bring). */
export async function bringEverything(project: string, remote: TeamRemote, index: TeamIndex): Promise<TeamIndex> {
  if (index.size) await bringRecords(project, () => remote.bringAll(index, ['record', 'session', 'link', 'deleted']));
  return index;
}

/** Bring only what is in question (policy 5.22): these items, those the team holds that this clone
 * does not have in that version. Records come beside this clone's own and are settled
 * (bringRecords); `lost` gets the commits whose guide written here gave way to the team's.
 * Returns how many came. */
export async function bring(project: string, remote: TeamRemote, index: TeamIndex, items: TeamItem[], lost: string[] = []): Promise<number> {
  const records = items.filter(item => item.kind === 'record' && index.has(item)).map(item => item.id);
  let count = 0;
  const fetch = async () => { count = await remote.bring(index, items); };
  if (records.length) await bringRecords(project, fetch, new Set(records), lost); else await fetch();
  return count;
}

/** The records and links of these commits; then, for each with a link and no record that explains
 * all of it, those of the commits it came from, as deep as followLinks goes, one fetch per step. `depth` 0 fetches
 * only the commits' own. Returns every commit asked about. */
export async function fetchRecordsOf(project: string, remote: TeamRemote, index: TeamIndex, commits: Iterable<string>, depth = 20): Promise<Set<string>> {
  const seen = new Set<string>();
  let todo = [...new Set(commits)];
  for (let step = 0; todo.length; step++) {
    for (const commit of todo) seen.add(commit);
    await bring(project, remote, index, todo.flatMap((id): TeamItem[] => [{ kind: 'record', id }, { kind: 'link', id }]));
    if (step >= depth) break;
    // Read a link only where there is one: a branch can reach many thousands of commits.
    const data = commitData(project);
    const records = data.records.known();
    const linked = new Set([...data.links.list('own').keys(), ...data.links.list('team').keys()]);
    const both = todo.filter(commit => records.has(commit) && linked.has(commit));
    const bytes = data.records.atMany(both.map(commit => records.get(commit)!));
    const explained = new Set(both.filter((_, k) => { try { return explainsAll(JSON.parse(bytes[k]!.toString('utf8')) as CommitRecord); } catch { return false; } }));
    todo = [...new Set(todo.filter(commit => linked.has(commit) && !explained.has(commit)).flatMap(commit => readLink(project, commit)?.from ?? []))].filter(commit => !seen.has(commit));
  }
  return seen;
}

/** Every record on the remote, never a session: only for the two lookups that go by what is in a
 * record, not by its commit (a Wisdom-Record line's ID, relink's patch-id), and only when the
 * narrow fetch found nothing. Records are small; sessions are what is large. */
export async function fetchAllRecords(project: string, remote: TeamRemote, index: TeamIndex): Promise<void> {
  if (index.ids('record').length) await bringRecords(project, () => remote.bringAll(index, ['record']));
}

/** This clone's links of commits in `history` (team-mode commits only) that the remote lacks. A
 * link the remote has in another version (CI wrote its own for the same commit) stays here:
 * readers take the stronger of the two. */
function unpushedLinks(project: string, index: TeamIndex, history: Set<string>): Versioned[] {
  return [...commitData(project).links.list('own')].flatMap(([commit, version]) =>
    history.has(commit) && !index.has({ kind: 'link', id: commit }) && teamCommit(project, commit) ? [{ kind: 'link' as const, id: commit, version }] : []);
}

/** Commits links lead to from `history`, however many links deep: a commit amended or rebased
 * before it was ever pushed is on no branch, so without this its record would never reach the
 * remote, and the link would point at nothing there. A teammate's links count too: a guide for a
 * commit they rewrote still has to reach the remote. */
function linkedCommits(project: string, history: Set<string>): Set<string> {
  const found = new Set<string>();
  const links = loadLinks(project);
  const todo = [...links.keys()].filter(commit => history.has(commit));
  for (let commit = todo.pop(); commit; commit = todo.pop()) {
    for (const from of links.get(commit)?.from ?? []) if (!found.has(from) && !history.has(from)) { found.add(from); todo.push(from); }
  }
  return found;
}

const headHistory = (project: string) => new Set(gitText(project, ['rev-list', '--max-count=2000', 'HEAD']).split('\n'));

/** The commits a push is about (policy 5.22): what the commits being pushed reach, as git's
 * pre-push hook lists them (`tips`; empty for a push that only deletes). Without a list (`wisdom
 * team push` by hand, an up-to-date push, a hook installed before the list was passed on),
 * HEAD's history. Up to 2000 commits either way. */
export function pushHistory(project: string, tips?: string[]): Set<string> {
  if (!tips) return headHistory(project);
  const commits = tips.filter(tip => refExists(project, tip));
  if (!commits.length) return new Set();
  return new Set(gitText(project, ['rev-list', '--max-count=2000', '--stdin'], { input: commits.join('\n') + '\n' }).split('\n').filter(Boolean));
}

/** Send this clone's links that the remote lacks, on their own: what the outbox retries when a
 * push could not send them, for the commits of that push (`tips`, as in pushHistory). Returns
 * how many went; throws when the push fails. */
export async function pushLinks(project: string, remoteName?: string, tips?: string[]): Promise<{ remote: string; links: number }> {
  const policy = policyOrThrow(project);
  const { remote, index } = await teamIndex(project, policy, remoteName);
  const links = unpushedLinks(project, index, pushHistory(project, tips));
  if (links.length) {
    try { await remote.send(links); }
    catch (error) { throw new Error(`Commit links could not be pushed to ${remote.name}: ${reason(error)}`); }
  }
  return { remote: remote.name, links: links.length };
}

export const sessionKey = (recorder: string, id: string) => `${recorder}/${refSafe(id)}`;

/** How much of each of these sessions the team's store holds now, asked of the store itself (a
 * version written here is not yet sent: a push writes it first). `all`: the store has the version
 * written here and it holds every record this session has; `part`: it has an older one, or one
 * this clone cannot read; `none`: nothing. For `wisdom delete --pushed`: only `all` is safe to
 * delete here, since the rest would be lost. */
export async function pushedSessions(captures: SessionStore, dataDir: string, ids: string[], remoteName?: string): Promise<{ remote: string; sessions: Record<string, 'all' | 'part' | 'none'> }> {
  const project = projectOf(captures);
  const { remote, index } = await teamIndex(project, policyOrThrow(project), remoteName);
  const me = recorderId(dataDir);
  const kept = commitData(project).sessions;
  const sessions: Record<string, 'all' | 'part' | 'none'> = {};
  for (const id of ids) {
    const key = sessionKey(me, id);
    const there = index.get({ kind: 'session', id: key });
    if (!there) { sessions[id] = 'none'; continue; }
    let lastSeq: unknown;
    try { lastSeq = there === kept.version('own', key) ? JSON.parse(kept.file(there, 'meta.json')?.toString('utf8') ?? '{}').lastSeq : undefined; }
    catch { lastSeq = undefined; }
    sessions[id] = lastSeq !== undefined && lastSeq === captures.database.lastSeq(id) ? 'all' : 'part';
  }
  return { remote: remote.name, sessions };
}

/** Records of the commits in `history`, or reached through this clone's links from one of them
 * (`linked`), that the remote does not have in this version, of commits made in team mode
 * (teamCommit): work recorded before the policy file was committed is not sent. */
function unpushedRecords(project: string, index: TeamIndex, history: Set<string>, linked: Set<string>): { commit: string; ref: string; sha: string; record: CommitRecord }[] {
  const records = commitData(project).records;
  return [...records.list('own')].flatMap(([commit, sha]) => {
    if (!(history.has(commit) || linked.has(commit)) || index.get({ kind: 'record', id: commit }) === sha || !teamCommit(project, commit)) return [];
    const bytes = records.at(sha);
    return bytes ? [{ commit, ref: recordRef(commit), sha, record: JSON.parse(bytes.toString('utf8')) as CommitRecord }] : [];
  });
}

/** Why the project's check stopped a session, in a few fixed words: its own output can quote
 * the very thing it refused, so it is never shown. */
function checkFailure(error: unknown): string {
  const e = error as { status?: number | null; signal?: string | null; code?: string; stderr?: Buffer | string };
  if (e.code === 'ETIMEDOUT' || e.signal) return 'the project\'s check timed out';
  const said = String(e.stderr ?? '');
  if (e.status === 127 || e.code === 'ENOENT' || /is not recognized|command not found|not found|No such file/i.test(said)) return 'the project\'s check could not run here';
  return 'refused by the project\'s check';
}

/** Records of the commits in `history` (or through their links) that are on the remote already, as this clone has them. */
function pushedRecords(project: string, index: TeamIndex, history: Set<string>, linked: Set<string>): CommitRecord[] {
  const records = commitData(project).records;
  return [...records.list('own')].flatMap(([commit, sha]) => {
    if (!(history.has(commit) || linked.has(commit)) || !index.has({ kind: 'record', id: commit })) return [];
    const bytes = records.at(sha);
    try { return bytes ? [JSON.parse(bytes.toString('utf8')) as CommitRecord] : []; } catch { return []; }
  });
}

/** A new version of one session on its ref: the redacted share file, and who recorded it. */
function sessionVersion(captures: SessionStore, project: string, dataDir: string, policy: Policy, id: string): { ref: string; sha: string; changed: boolean; note?: string } {
  const me = recorderId(dataDir);
  const key = sessionKey(me, id);
  const ref = sessionRef(key);
  const sessions = commitData(project).sessions;
  const parent = sessions.version('own', key);
  const lastSeq = captures.database.lastSeq(id);
  const previous = parent ? sessions.file(parent, 'meta.json') : undefined;
  if (previous && JSON.parse(previous.toString('utf8')).lastSeq === lastSeq) return { ref, sha: parent!, changed: false };
  const exported = view(captures, { view: 'export', capture: id }) as Exported;
  const draft = draftFrom([exported]);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-push-'));
  try {
    const file = path.join(temp, 'session.wisdom-share');
    // Pushing is unattended, so every finding is redacted, in this file only.
    writeShare(draft, draft.findings, file);
    if (policy.check) {
      // An untrusted check is never skipped: the session waits, so nothing goes out unchecked,
      // and is tried again at each push once the person has run wisdom team trust.
      if (!trusted(dataDir, policy.check)) return { ref, sha: parent ?? '', changed: false, note: 'the project\'s check is not trusted on this machine yet (wisdom team trust)' };
      try { execSync(`${policy.check} "${file}"`, { cwd: project, stdio: 'pipe', windowsHide: true, timeout: 120_000 }); }
      catch (error) { return { ref, sha: parent ?? '', changed: false, note: checkFailure(error) }; }
    }
    const manifest = exported.manifest;
    const meta = { sessionId: id, harness: manifest.harness, recorder: me, startedAt: manifest.startedAt, lastSeq,
      pushedAt: new Date().toISOString(), redactions: draft.findings.length,
      ...(policy.identity !== false ? { identity: gitIdentity(project) } : {}) };
    const sha = sessions.write({ 'session.wisdom-share': fs.readFileSync(file), 'meta.json': JSON.stringify(meta, null, 2) + '\n' },
      `wisdom session ${id}`, parent);
    sessions.set('own', key, sha);
    return { ref, sha, changed: true, note: draft.findings.length ? `${draft.findings.length} possible secrets redacted` : undefined };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

/** Every string in a value with what the secret scan finds redacted, as in a share file. */
function redactStrings(value: unknown, found: Map<string, string>): unknown {
  if (typeof value === 'string') {
    const matches = scanSecrets(value);
    if (!matches.length) return value;
    for (const match of matches) found.set(match.value, match.kind);
    return redactSecrets(value, new Map(matches.map(match => [match.value, match.kind])));
  }
  if (Array.isArray(value)) return value.map(item => redactStrings(item, found));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item, found)]));
  return value;
}

/** A record is pushed as its ref, every version in it. Its guide is text, and may quote a request
 * (the plain guide does, verbatim) or anything the model read, so before a push every version
 * not on the remote yet is scanned with the share file's patterns. When one holds something,
 * the versions not yet pushed are replaced by one redacted version on top of the remote's (or
 * alone), so no unredacted version leaves. The record is derived, not evidence: the sessions it
 * cites keep their originals. Returns how many values were redacted. */
function redactRecord(project: string, ref: string, remoteSha: string | undefined): number {
  const commit = ref.slice('refs/wisdom/records/'.length);
  const records = commitData(project).records;
  const onRemote = remoteSha && versionHere(project, remoteSha);
  let versions: string[];
  const current = records.version('own', commit);
  try { versions = current ? records.history(current, onRemote ? remoteSha : undefined) : []; }
  catch { return 0; }
  if (!versions.some(version => scanSecrets(records.at(version)?.toString('utf8') ?? '').length)) return 0;
  const found = new Map<string, string>();
  const latest = JSON.parse(records.read('own', commit)!.toString('utf8'));
  const clean = redactStrings(latest, found);
  records.set('own', commit, records.write(JSON.stringify(clean, null, 2) + '\n',
    `wisdom record, ${found.size} possible secret(s) redacted before push`, onRemote ? remoteSha : undefined));
  return found.size;
}

export interface PushResult { remote: string;
  /** `heldBack`: the short cause, when the session was not pushed and Wisdom retries it at the next push. */
  sessions: { id: string; state: string; heldBack?: string }[];
  /** Session versions the store took at this push. */
  sessionsSent: number; records: number; missing: string[];
  /** Commits whose guide written here gave way to a final one on the remote, and those whose
   * record on the remote was changed after its guide was final: neither is pushed over. */
  lost: string[]; changed: string[];
  /** Values the secret scan redacted in the commit records pushed. */
  recordRedactions: number;
  /** Commit links sent, and why none went when they could not be (the outbox retries them). */
  links: number; linksFailed?: string }

/** `wisdom team push`: links first, then sessions, then the records that name them, then a
 * check that the remote holds every session those records name. Links go first because they
 * are a few hundred bytes each: a long session upload that fails or runs out of time must not
 * take them down with it. A link that fails is kept here (the outbox) and does not stop the rest.
 * `tips`: the commits being pushed, as pre-push's stdin lists them (pushHistory). */
export async function push(captures: SessionStore, dataDir: string, remoteName?: string, tips?: string[]): Promise<PushResult> {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const me = recorderId(dataDir);
  const { remote: store, index: refs } = await teamIndex(project, policy, remoteName);
  const remote = store.name;
  const history = pushHistory(project, tips);
  // The links a teammate sent for these commits, so the records behind a rewrite of theirs are found.
  await bring(project, store, refs, [...history].map((id): TeamItem => ({ kind: 'link', id })));
  const linked = linkedCommits(project, history);
  // Only what this push is about: the deletion list, and the team's versions of these commits'
  // records, so a version redacted here goes on top of the team's.
  const lost: string[] = [];
  const recordItems = [...history, ...linked].map((id): TeamItem => ({ kind: 'record', id }));
  await bring(project, store, refs, [{ kind: 'deleted', id: '' }, ...recordItems], lost);
  let changed = new Set(changedOnRemote(project, refs, [...history, ...linked]));
  const toSend = (now: TeamIndex) => unpushedRecords(project, now, history, linked).filter(({ commit }) => !changed.has(commit));
  const links = unpushedLinks(project, refs, history);
  let linksFailed: string | undefined;
  if (links.length) {
    try { await store.send(links); }
    catch (error) { linksFailed = reason(error); }
  }
  const deleted = new Set(readDeleted(project).map(d => d.key));
  let records = toSend(refs);
  const own = new Set(captures.database.manifests().map(m => m.captureId));
  const mine = (record: CommitRecord) => record.sessions.filter(s => (s.recorder ?? me) === me && own.has(s.id)).map(s => s.id);
  // A session held back at an earlier push (the project's check refused it, or could not run)
  // while its record went: a record on the remote names it, the remote lacks it. Each push
  // tries it again, until it goes or the team deletes it.
  const onRemote = (id: string) => refs.has({ kind: 'session', id: sessionKey(me, id) });
  const heldBack = new Set(pushedRecords(project, refs, history, linked).flatMap(mine).filter(id => !onRemote(id) && !deleted.has(sessionKey(me, id))));
  const wanted = [...new Set([...records.flatMap(({ record }) => mine(record)), ...heldBack])];
  const sessions: PushResult['sessions'] = [];
  const put: Versioned[] = [];
  for (const id of wanted) {
    if (deleted.has(sessionKey(me, id))) { sessions.push({ id, state: 'deleted by the team, not pushed' }); continue; }
    const version = sessionVersion(captures, project, dataDir, policy, id);
    if (!version.sha) { sessions.push({ id, state: `not pushed: ${version.note}`, heldBack: version.note }); continue; }
    const item: TeamItem = { kind: 'session', id: sessionKey(me, id) };
    // The team's store may lack a version this clone already had (a store just switched to): it goes too.
    const sending = refs.get(item) !== version.sha;
    if (sending) put.push({ ...item, version: version.sha });
    const state = version.changed ? 'new version' : sending ? 'sent, unchanged here' : 'unchanged';
    sessions.push({ id, state: [state, version.note].filter(Boolean).join(', ') });
  }
  if (put.length) {
    try { await store.send(put); }
    catch (error) { throw new Error(`Sessions could not be pushed to ${remote}, so no records were pushed: ${reason(error)}`); }
  }
  let recordRedactions = 0;
  let sent = 0;
  let listed = refs;
  for (let attempt = 0; records.length; attempt++) {
    for (const { commit, ref } of records) recordRedactions += redactRecord(project, ref, listed.get({ kind: 'record', id: commit }));
    try {
      const own = commitData(project).records;
      await store.send(records.map(({ commit }) => ({ kind: 'record' as const, id: commit, version: own.version('own', commit)! })));
      // What the remote holds now: from here on, a passing guide in it is final.
      const kept = commitData(project).records;
      const here = kept.list('own'), beside = kept.list('team'), finals = kept.list('final');
      kept.apply(records.flatMap(({ ref }) => {
        const commit = ref.slice('refs/wisdom/records/'.length), sha = here.get(commit)!;
        return [{ scope: 'team' as const, commit, version: sha, old: beside.get(commit) },
          ...(passed(recordAt(project, sha)?.guide) ? [{ scope: 'final' as const, commit, version: sha, old: finals.get(commit) }] : [])];
      }));
      sent += records.length;
      break;
    } catch (error) {
      // Someone's push came first: settle with what they sent, and try once more.
      if (attempt) throw new Error(`Records could not be pushed to ${remote}: ${reason(error)}`);
      const asked = records.map(({ commit }) => commit);
      listed = await store.index();
      await bring(project, store, listed, recordItems, lost);
      changed = new Set(changedOnRemote(project, listed, [...history, ...linked]));
      sent += asked.filter(commit => listed.get({ kind: 'record', id: commit }) === commitData(project).records.version('own', commit)).length;
      records = toSend(listed);
    }
  }
  // Ready check: every session a pushed record names is on the remote.
  const after = await store.index();
  const missing = [...new Set(records.flatMap(({ record }) => record.sessions.map(s => sessionKey(s.recorder ?? me, s.id))))]
    .filter(key => !after.has({ kind: 'session', id: key }));
  return { remote, sessions, sessionsSent: put.length, records: sent, missing, lost: [...new Set(lost)], changed: [...changed], recordRedactions, links: linksFailed ? 0 : links.length, ...(linksFailed ? { linksFailed } : {}) };
}

interface Imports { [key: string]: { commit: string; shareId: string } }

/** `wisdom team fetch`: only what this clone's own branches reach (policy 5.22): their commits'
 * records and links, the records those links lead to, and the teammates' sessions those records
 * name, which become read-only copies here (a newer version replaces the older one). The
 * deletion list comes whole and is applied whole, whatever the branches reach (policy 5.18). */
export async function fetchTeam(captures: SessionStore, library: SharedLibrary, dataDir: string, remoteName?: string):
  Promise<{ imported: string[]; removed: string[]; notRemoved: number; records: number; sharesKept: { session: string; share: string }[] }> {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const me = recorderId(dataDir);
  library.finishRemovals();
  const { remote, index: refs } = await teamIndex(project, policy, remoteName);
  await bring(project, remote, refs, [{ kind: 'deleted', id: '' }]);
  const deleted = new Set(readDeleted(project).map(d => d.key));
  // The person's own branches, not their copies of the remote's: a merged pull request's records
  // come once they pull main, as git itself works.
  let branches: string[] = [];
  try { branches = gitText(project, ['rev-list', '--branches']).split('\n').filter(Boolean); } catch { /* no commit yet */ }
  const reached = await fetchRecordsOf(project, remote, refs, branches);
  const data = commitData(project);
  const kept = data.records.known();
  const keys = new Set<string>();
  for (const commit of reached) {
    const version = kept.get(commit);
    const bytes = version ? data.records.at(version) : undefined;
    let record: CommitRecord | undefined;
    try { record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined; } catch { record = undefined; }
    for (const s of record?.sessions ?? []) if (s.recorder && s.recorder !== me) keys.add(sessionKey(s.recorder, s.id));
  }
  await bring(project, remote, refs, [...keys].filter(key => !deleted.has(key)).map((id): TeamItem => ({ kind: 'session', id })));
  const imports: Imports = fs.existsSync(teamImportsFile(dataDir)) ? JSON.parse(fs.readFileSync(teamImportsFile(dataDir), 'utf8')) : {};
  const imported: string[] = [], removed: string[] = [];
  const sharesKept: { session: string; share: string }[] = [];
  for (const [key, sha] of data.sessions.list('team')) {
    if (key.startsWith(`${me}/`) || deleted.has(key)) continue;
    // Already here, unless its folder is gone (a removal cut short, or by hand): then it is read again.
    if (imports[key]?.commit === sha && fs.existsSync(path.join(library.dir, imports[key].shareId))) continue;
    const bytes = data.sessions.file(sha, 'session.wisdom-share');
    if (!bytes) continue;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-fetch-'));
    try {
      const file = path.join(temp, `${refSafe(key)}.wisdom-share`);
      fs.writeFileSync(file, bytes);
      const { store } = library.import(file);
      if (imports[key] && imports[key].shareId !== store.shared.shareId) library.remove(imports[key].shareId);
      imports[key] = { commit: sha, shareId: store.shared.shareId };
      imported.push(key);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  for (const key of deleted) {
    // A copy whose folder could not be deleted yet stays on the library's pending list, which
    // finishes it at the next fetch or daemon start; it is not counted as removed until then.
    if (imports[key]) {
      // Shares made from it are the person's (policy 5.41): they stay, each said by its share ID.
      const id = library.all.find(store => store.shared.shareId === imports[key].shareId)?.ids[0];
      if (id) for (const share of library.sharesOf(id)) sharesKept.push({ session: id, share });
      if (library.remove(imports[key].shareId)) removed.push(key);
      delete imports[key];
    }
    data.sessions.drop('team', key);
    if (key.startsWith(`${me}/`)) data.sessions.drop('own', key);
  }
  writeJson(teamImportsFile(dataDir), imports);
  return { imported, removed, notRemoved: library.pending.length, records: data.records.list('own').size, sharesKept };
}

/** Add keys to the team's deletion list and remove their refs from the remote. The list is
 * shared, so another clone cannot push a deleted session back. */
async function deleteKeys(project: string, remote: TeamRemote, keys: string[], why: Deleted['reason']): Promise<void> {
  if (!keys.length) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refs = await bringEverything(project, remote, await remote.index());
    const list = readDeleted(project);
    const known = new Set(list.map(d => d.key));
    const now = new Date().toISOString();
    for (const key of keys) if (!known.has(key)) list.push({ key, deletedAt: now, reason: why });
    const deletions = commitData(project).deletions;
    const sha = deletions.write(JSON.stringify(list, null, 2) + '\n', `wisdom: ${why} ${keys.length} session(s)`, deletions.version());
    try { await remote.send([{ kind: 'deleted', id: '', version: sha }], keys.map((id): TeamItem => ({ kind: 'session', id })).filter(item => refs.has(item))); }
    catch (error) { if (attempt) throw new Error(`The deletion could not be pushed: ${reason(error)}`); continue; }
    deletions.set(sha);
    const sessions = commitData(project).sessions;
    for (const key of keys) { sessions.drop('team', key); sessions.drop('own', key); }
    return;
  }
}

/** A pushed session as a person reads it before it is removed: its key, whose it is, its agent,
 * and when it started and was last pushed (from its meta.json, when this clone can read it). */
export interface TeamSession { key: string; mine: boolean; harness?: string; startedAt?: string; pushedAt?: string }

export function describeKeys(project: string, dataDir: string, keys: string[]): TeamSession[] {
  const me = recorderIn(dataDir);
  const sessions = commitData(project).sessions;
  return keys.map(key => {
    const version = sessions.version('team', key) ?? sessions.version('own', key);
    let meta: any = {};
    try { meta = version ? JSON.parse(sessions.file(version, 'meta.json')?.toString('utf8') ?? '{}') : {}; } catch { /* described by its key alone */ }
    return { key, mine: !!me && key.startsWith(`${me}/`), harness: meta.harness, startedAt: meta.startedAt, pushedAt: meta.pushedAt };
  });
}

/** `wisdom team delete <session>`: by its ID, a prefix, or its full key (recorder/session).
 * `preview`: name it, remove nothing. */
export async function deleteTeamSession(captures: SessionStore, dataDir: string, name: string, remoteName?: string, preview = false): Promise<TeamSession> {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const { remote, index } = await teamIndex(project, policy, remoteName);
  const refs = await bringEverything(project, remote, index);
  const keys = refs.ids('session');
  const matches = keys.filter(key => key === name || key.split('/')[1] === refSafe(name) || (name.length >= 8 && key.split('/')[1]?.startsWith(name)));
  if (matches.length !== 1) throw new Error(matches.length ? `"${name}" matches ${matches.length} pushed sessions: ${matches.join(', ')}. Use the full key.` : `No pushed session matches "${name}".`);
  const [found] = describeKeys(project, dataDir, matches);
  if (!preview) await deleteKeys(project, remote, matches, 'deleted');
  return found;
}

/** `wisdom team prune`: remove pushed sessions older than the policy's retention, keeping any
 * a pushed record still names when the policy says so. `options.preview`: list them, remove
 * nothing; `options.only`: remove only these of them (the ones a person was shown). */
export async function prune(captures: SessionStore, remoteName?: string, now = Date.now(), options: { preview?: boolean; only?: string[] } = {}): Promise<string[]> {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  if (!policy.retentionDays) throw new Error('wisdom-team.yaml sets no retentionDays, so nothing is pruned.');
  const { remote, index } = await teamIndex(project, policy, remoteName);
  await bringEverything(project, remote, index);
  const referenced = new Set<string>();
  if (policy.keepReferenced !== false) {
    const records = commitData(project).records;
    for (const [, version] of records.list('own')) {
      const bytes = records.at(version);
      const record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined;
      for (const s of record?.sessions ?? []) if (s.recorder) referenced.add(sessionKey(s.recorder, s.id));
    }
  }
  const cutoff = now - policy.retentionDays * 86_400_000;
  const sessions = commitData(project).sessions;
  const old = [...sessions.list('team')].flatMap(([key, sha]) => {
    const meta = sessions.file(sha, 'meta.json');
    const startedAt = meta ? Date.parse(JSON.parse(meta.toString('utf8')).startedAt) : NaN;
    return Number.isFinite(startedAt) && startedAt < cutoff && !referenced.has(key) ? [key] : [];
  }).filter(key => !options.only || options.only.includes(key));
  if (!options.preview) await deleteKeys(project, remote, old, 'retention');
  return old;
}

/** What `prune` would remove, described for the person to read first. */
export async function pruneList(captures: SessionStore, dataDir: string, remoteName?: string): Promise<TeamSession[]> {
  return describeKeys(projectOf(captures), dataDir, await prune(captures, remoteName, Date.now(), { preview: true }));
}

/** `wisdom team check --range base..head`, for CI: every commit of the PR with agent work has a
 * checked guide, and every session its record names is on the remote. Needs no data folder. */
/** One commit as the check found it: `problems` fail it (the check's own rules); `recorded`:
 * whether any record stands for it (none fails nothing: made without Wisdom, or not linked yet).
 * `guides`: the passing guides found. They fail nothing, and are said as a warning by kind. */
export interface CheckedCommit { sha: string; subject: string; recorded: boolean; problems: string[]; guides?: ('model' | 'plain')[] }

/** One line for each kind of passing guide, however many commits: what a reviewer should know
 * about it. A model can be wrong; a plain guide does not explain. */
export function guideWarnings(commits: CheckedCommit[]): string[] {
  const count = (kind: 'model' | 'plain') => commits.flatMap(c => c.guides ?? []).filter(k => k === kind).length;
  const guides = (n: number) => `${n} ${n === 1 ? 'guide' : 'guides'}`;
  return [
    ...(count('model') ? [`${guides(count('model'))} written by a model, so it may be wrong: the check proves its citations exist, not that it is right`] : []),
    ...(count('plain') ? [`${guides(count('plain'))} built from the record with no model: it says which steps made the change, not why`] : []),
  ];
}

/** How to fix what the check found, one line per kind of problem. */
export function fixes(commits: CheckedCommit[]): string[] {
  const problems = commits.flatMap(c => c.problems);
  return [
    ...(problems.some(p => /^agent work without a guide|^the guide did not pass/.test(p)) ? ['a guide: someone with its sessions recorded runs wisdom guide <commit>, pushes again, and re-runs this check (pushing only a guide starts no run)'] : []),
    ...(problems.some(p => /^session .* is not on /.test(p)) ? ['a session: it goes with its author\'s next push; then re-run this check'] : []),
  ];
}

export async function prCheck(cwd: string, range: string, remoteName?: string): Promise<{ ok: boolean; text: string; commits: CheckedCommit[] }> {
  const policy = policyOrThrow(cwd);
  if (range.startsWith('-')) throw new Error(`"${range}" is not a range.`);
  const { remote: store, index: refs } = await teamIndex(cwd, policy, remoteName);
  const remote = store.name;
  const commits = gitText(cwd, ['rev-list', '--no-merges', '--reverse', range]).split('\n').filter(Boolean);
  // Only what the range is about (policy 5.22): its commits' records and links, and the records
  // those links lead to. Never a session: the remote's list says whether each one is there.
  await fetchRecordsOf(cwd, store, refs, commits);
  // A commit whose links lead to no record, and whose message names records not here (its
  // Wisdom-Record lines, the backup), can find them only by reading every record: then every
  // record comes, no session.
  const carried = [...new Set(commits.flatMap(sha => {
    const text = commitData(cwd).records.text(sha);
    let own: CommitRecord | undefined;
    try { own = text ? JSON.parse(text) as CommitRecord : undefined; } catch { own = undefined; }
    if (readLink(cwd, sha) && ((own && explainsAll(own)) || followLinks(cwd, sha)?.some(found => found.record))) return [];
    const ownId = own?.recordId;
    return recordIds(cwd, sha).filter(id => id !== ownId);
  }))];
  const namedHere = new Set(commitData(cwd).records.withIds(carried).map(found => (JSON.parse(found.text) as CommitRecord).recordId));
  if (carried.some(id => !namedHere.has(id))) await fetchAllRecords(cwd, store, refs);
  const lines: string[] = [];
  const checked: CheckedCommit[] = [];
  const context = { remote, requireGuides: policy.requireGuides !== false,
    sessionOnRemote: (recorder: string, id: string) => refs.has({ kind: 'session', id: sessionKey(recorder, id) }) };
  let failed = 0;
  for (const sha of commits) {
    const subject = gitText(cwd, ['log', '-1', '--format=%s', sha]);
    const entry: CheckedCommit = { sha, subject, recorded: false, problems: [] };
    checked.push(entry);
    lines.push(`${sha.slice(0, 12)}  ${subject}`);
    // A commit rewritten where its record was not kept (a squash merge on the server) has no
    // record under its own hash. Its links lead to the records that stand for it; failing a
    // link, the records its message names through their Wisdom-Record lines (the backup). A
    // record of its own that does not explain the whole commit (a teammate's rewrite) is checked
    // together with those its links add.
    const own = commitData(cwd).records.text(sha);
    const ownRecord = own ? JSON.parse(own) as CommitRecord : undefined;
    const linked = ownRecord && explainsAll(ownRecord) ? undefined : followLinks(cwd, sha);
    let texts: string[] = own ? [own] : [];
    const earlier = ownRecord && linked ? addedTo(ownRecord, linked) : linked ?? [];
    if (earlier.length) {
      const kept = earlier.filter(found => found.record);
      lines.push(ownRecord ? `    its own record does not explain all of it; ${linkWords(earlier[0].via[0])}: ${kept.length} recorded commit${kept.length === 1 ? '' : 's'} from before checked too`
        : `    no record of its own; ${linkWords(earlier[0].via[0])}: ${kept.length} recorded commit${kept.length === 1 ? ' stands' : 's stand'} for it`);
      const absent = earlier.filter(found => !found.record).map(found => found.commit.slice(0, 12));
      if (absent.length) lines.push(`    no record here of ${absent.join(', ')}, which it came from: not pushed, or made without Wisdom`);
      texts.push(...kept.map(found => JSON.stringify(found.record)));
    }
    if (!linked?.some(found => found.record)) {
      const carried = carriedRecords(cwd, sha, ownRecord).map(record => JSON.stringify(record));
      if (carried.length) lines.push(`    carries ${carried.length} recorded commit${carried.length === 1 ? '' : 's'} through their Wisdom-Record lines`);
      texts = [...texts, ...carried];
    }
    if (!texts.length) { lines.push(linked ? '    no record of the commits it came from is here' : '    no record or link: made without Wisdom, or not linked yet (wisdom team relink), or its record was not pushed (wisdom team push)'); continue; }
    entry.recorded = true;
    let problems = 0;
    for (const text of texts) {
      const found = checkRecord(JSON.parse(text) as CommitRecord, sha, context);
      problems += found.problems.length;
      entry.problems.push(...found.problems);
      if (found.guide) (entry.guides ??= []).push(found.guide);
      lines.push(found.line);
    }
    if (problems) failed++;
  }
  const notes = [...guideWarnings(checked).map(line => `warning: ${line}`), ...fixes(checked).map(line => `to fix ${line}`)];
  if (notes.length) lines.push('', ...notes);
  lines.unshift(`${commits.length} commits · ${failed ? `${failed} need attention` : 'all good'}`, '');
  return { ok: !failed, text: lines.join('\n'), commits: checked };
}
