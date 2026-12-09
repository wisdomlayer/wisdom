import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { draftFrom, writeShare, type Exported } from '../share/share.js';
import { view } from '../read/views.js';
import { agentWork, explainsAll, projectOf, type CommitRecord, type RecordGuide } from './commits.js';
import { plainWritten } from './writer.js';
import { problemSummary } from './plain.js';
import { catFiles, commitFiles, deleteRef, FETCHED_LINKS, FETCHED_RECORDS, FINAL_RECORDS, git, gitError, gitIdentity, gitText, isAncestor, listRefs, oldPolicyNote, readFile, readPolicy, recordIds, recordRef, recorderId, recordRefs, recordsWithIds, recordText, teamCommit,
  refExists, refSafe, remoteRef, resolve, sessionRef, setRef, setRefs, trusted, type Policy } from './gitrefs.js';
import { addedTo, carriedRecords, followLinks, linkWords, loadLinks, readLink } from './links.js';
import { writeJson } from '../storage/ledger.js';
import { redactSecrets, scanSecrets } from '../share/secrets.js';
import type { SessionStore } from '../storage/store.js';
import { teamImportsFile, type SharedLibrary } from '../share/shared.js';

/** Team mode: sessions and commit records travel through the team's own git remote as hidden
 * refs, never a branch and never to Wisdom. Sessions go first, then the records that point to
 * them, so a record never names a session the remote lacks. Every session goes through the
 * share export, its secrets always redacted (no one is there to ask), never the raw `.wisdom/`
 * folder and never logins. Each push adds a version on top of the last, fast-forward only.
 */

const DELETED = 'refs/wisdom/deleted';
export const FETCHED = 'refs/wisdom/fetched/sessions/';

interface Deleted { key: string; deletedAt: string; reason: 'deleted' | 'retention' }

export function policyOrThrow(project: string): Policy {
  const policy = readPolicy(project);
  if (!policy) throw new Error(oldPolicyNote(project)
    ?? 'This repository has no wisdom-team.yaml, so Wisdom is in local mode: nothing is pushed. An admin starts team mode with: wisdom connect');
  return policy;
}

/** The remote's Wisdom refs for this repository. */
export function remoteRefs(project: string, remote: string, policy: Policy): Map<string, string> {
  let out: string;
  try { out = gitText(project, ['ls-remote', remote, `refs/wisdom/${policy.repoId}/*`]); }
  catch (error) { throw new Error(`Cannot reach the remote "${remote}": ${gitError(error)}. Name another with --remote, or set "remote" in wisdom-team.yaml.`); }
  return new Map(out ? out.split('\n').map(line => { const [sha, ref] = line.split('\t'); return [ref, sha] as [string, string]; }) : []);
}

export function readDeleted(project: string): Deleted[] {
  const bytes = readFile(project, DELETED, 'deleted.json');
  try { return bytes ? JSON.parse(bytes.toString('utf8')) : []; } catch { return []; }
}

// ---------- records: the remote's copies and this clone's own ----------

/** A guide that passed its check. Once pushed it is final (policy 6.12): nothing replaces it. */
export const passed = (guide: RecordGuide | undefined): boolean => !!guide && !guide.problems.length;

function recordAt(project: string, sha: string | undefined): CommitRecord | undefined {
  const bytes = sha ? readFile(project, sha, 'record.json') : undefined;
  try { return bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined; } catch { return undefined; }
}

/** The final guide of a commit, as this clone last saw the remote. */
export function finalGuide(project: string, commit: string): RecordGuide | undefined {
  return [FINAL_RECORDS, FETCHED_RECORDS].map(prefix => recordAt(project, resolve(project, `${prefix}${commit}`))?.guide).find(passed);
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
function bringRecords(project: string, fetch: () => void, commits?: Iterable<string>, lost: string[] = []): void {
  const before = listRefs(project, FETCHED_RECORDS), finals = listRefs(project, FINAL_RECORDS);
  fetch();
  const theirs = listRefs(project, FETCHED_RECORDS);
  const ours = listRefs(project, 'refs/wisdom/records/');
  const changes: Parameters<typeof setRefs>[1] = [];
  for (const commit of commits ?? [...theirs.keys()].map(ref => ref.slice(FETCHED_RECORDS.length))) {
    const beside = `${FETCHED_RECORDS}${commit}`, ref = recordRef(commit);
    let their = theirs.get(beside);
    if (!their) continue;
    const final = finals.get(`${FINAL_RECORDS}${commit}`), seen = final ?? before.get(beside);
    if (seen && seen !== their && passed(recordAt(project, seen)?.guide) && readFile(project, seen, 'record.json')?.equals(readFile(project, their, 'record.json') ?? Buffer.alloc(0)) === false) {
      changes.push({ ref: beside, sha: seen, old: their });
      their = seen;
    }
    if (their !== final && passed(recordAt(project, their)?.guide)) changes.push({ ref: `${FINAL_RECORDS}${commit}`, sha: their, old: final });
    const our = ours.get(ref);
    if (our === their) continue;
    if (!our) { changes.push({ ref, sha: their }); continue; }
    const their_ = recordAt(project, their), our_ = recordAt(project, our);
    const take = () => {
      changes.push({ ref, sha: their, old: our });
      if (our_?.guide && our_.guide.text !== their_?.guide?.text && !isAncestor(project, our, their!)) lost.push(commit);
    };
    if (passed(their_?.guide) || isAncestor(project, our, their)) take();
    else if (isAncestor(project, their, our)) continue;
    else if (their_ && passed(our_?.guide)) {
      const { guideMissing: _, ...rest } = their_;
      changes.push({ ref, old: our, sha: commitFiles(project, { 'record.json': JSON.stringify({ ...rest, guide: our_!.guide }, null, 2) + '\n' }, `wisdom record for ${commit}`, their) });
    } else take();
  }
  setRefs(project, changes);
}

/** Commits whose record on the remote no longer reads as this clone first saw its final guide
 * (see bringRecords), after a fetch of them. */
function changedOnRemote(project: string, policy: Policy, refs: Map<string, string>, commits: Iterable<string>): string[] {
  const finals = listRefs(project, FINAL_RECORDS);
  return [...commits].filter(commit => {
    const seen = finals.get(`${FINAL_RECORDS}${commit}`), now = refs.get(remoteRef(policy.repoId, recordRef(commit)));
    return !!seen && !!now && seen !== now;
  });
}

/** Bring the deletion list and all the team's sessions, records and links here: only for what
 * is about the whole remote (`wisdom team delete`, `prune`). Everything else fetches only what
 * is in question (fetchOnly). Missing refs are fine. Never pruned, even where the person set
 * fetch.prune: a prune would delete every record of this clone's that is not pushed yet, since
 * the remote lacks it. */
export function fetchRefs(project: string, remote: string, policy: Policy, refs = remoteRefs(project, remote, policy)): Map<string, string> {
  const base = `refs/wisdom/${policy.repoId}/`;
  const specs = [`+${base}records/*:${FETCHED_RECORDS}*`, `+${base}sessions/*:${FETCHED}*`, `+${base}links/*:${FETCHED_LINKS}*`];
  if (refs.has(`${base}deleted`)) specs.push(`+${base}deleted:${DELETED}`);
  if ([...refs.keys()].length) bringRecords(project, () => git(project, ['fetch', '--no-tags', '--no-prune', '--quiet', remote, ...specs]));
  return refs;
}

/** One ref of the remote's (`from`, as `ls-remote` names it) and where it goes here (`to`). */
export type Spec = [from: string, to: string];

/** Move only what is in question (policy 5.22): fetch these refs, those the remote has (asking
 * for one it lacks would fail the whole fetch) and this clone does not have in that version.
 * They go to git on stdin, so thousands of them never meet Windows' command-line limit. Never
 * pruned (see fetchRefs). Records come beside this clone's own and are settled (bringRecords);
 * `lost` gets the commits whose guide written here gave way to the remote's. Returns how many were fetched. */
export function fetchOnly(project: string, remote: string, refs: Map<string, string>, specs: Spec[], lost: string[] = []): number {
  const here = listRefs(project, 'refs/wisdom/');
  const wanted = [...new Map(specs.filter(([from, to]) => refs.has(from) && here.get(to) !== refs.get(from)).map(([from, to]) => [to, `+${from}:${to}`])).values()];
  const fetch = () => { if (wanted.length) git(project, ['fetch', '--no-tags', '--no-prune', '--quiet', '--stdin', remote], { input: wanted.join('\n') + '\n' }); };
  const records = specs.filter(([from, to]) => refs.has(from) && to.startsWith(FETCHED_RECORDS)).map(([, to]) => to.slice(FETCHED_RECORDS.length));
  if (records.length) bringRecords(project, fetch, new Set(records), lost); else fetch();
  return wanted.length;
}

/** The records and links of these commits; then, for each with a link and no record that explains
 * all of it, those of the commits it came from, as deep as followLinks goes, one fetch per step. `depth` 0 fetches
 * only the commits' own. Returns every commit asked about. */
export function fetchRecordsOf(project: string, remote: string, policy: Policy, refs: Map<string, string>, commits: Iterable<string>, depth = 20): Set<string> {
  const base = `refs/wisdom/${policy.repoId}/`;
  const seen = new Set<string>();
  let todo = [...new Set(commits)];
  for (let step = 0; todo.length; step++) {
    for (const commit of todo) seen.add(commit);
    fetchOnly(project, remote, refs, todo.flatMap((commit): Spec[] => [[`${base}records/${commit}`, `${FETCHED_RECORDS}${commit}`], [`${base}links/${commit}`, `${FETCHED_LINKS}${commit}`]]));
    if (step >= depth) break;
    // Read a link only where there is one: a branch can reach many thousands of commits.
    const records = recordRefs(project);
    const linked = new Set([...listRefs(project, 'refs/wisdom/links/').keys(), ...listRefs(project, FETCHED_LINKS).keys()].map(ref => ref.slice(ref.lastIndexOf('/') + 1)));
    const both = todo.filter(commit => records.has(commit) && linked.has(commit));
    const bytes = catFiles(project, both.map(commit => `${records.get(commit)}:record.json`));
    const explained = new Set(both.filter((_, k) => { try { return explainsAll(JSON.parse(bytes[k]!.toString('utf8')) as CommitRecord); } catch { return false; } }));
    todo = [...new Set(todo.filter(commit => linked.has(commit) && !explained.has(commit)).flatMap(commit => readLink(project, commit)?.from ?? []))].filter(commit => !seen.has(commit));
  }
  return seen;
}

/** Every record on the remote, never a session: only for the two lookups that go by what is in a
 * record, not by its commit (a Wisdom-Record line's ID, relink's patch-id), and only when the
 * narrow fetch found nothing. Records are small; sessions are what is large. */
export function fetchAllRecords(project: string, remote: string, policy: Policy, refs: Map<string, string>): void {
  const base = `refs/wisdom/${policy.repoId}/records/`;
  if ([...refs.keys()].some(ref => ref.startsWith(base))) bringRecords(project, () => git(project, ['fetch', '--no-tags', '--no-prune', '--quiet', remote, `+${base}*:${FETCHED_RECORDS}*`]));
}

/** This clone's links of commits in `history` (team-mode commits only) that the remote lacks. A
 * link the remote has in another version (CI wrote its own for the same commit) stays here:
 * readers take the stronger of the two. */
function unpushedLinks(project: string, policy: Policy, refs: Map<string, string>, history: Set<string>): string[] {
  return [...listRefs(project, 'refs/wisdom/links/')].flatMap(([ref]) => {
    const commit = ref.slice('refs/wisdom/links/'.length);
    return history.has(commit) && !refs.has(remoteRef(policy.repoId, ref)) && teamCommit(project, commit) ? [ref] : [];
  });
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
export function pushLinks(project: string, remoteName?: string, tips?: string[]): { remote: string; links: number } {
  const policy = policyOrThrow(project);
  const remote = remoteName ?? policy.remote ?? 'origin';
  const refs = remoteRefs(project, remote, policy);
  const links = unpushedLinks(project, policy, refs, pushHistory(project, tips));
  if (links.length) {
    try { git(project, ['push', '--quiet', '--no-verify', remote, ...links.map(ref => `${ref}:${remoteRef(policy.repoId, ref)}`)]); }
    catch (error) { throw new Error(`Commit links could not be pushed to ${remote}: ${gitError(error)}`); }
  }
  return { remote, links: links.length };
}

export const sessionKey = (recorder: string, id: string) => `${recorder}/${refSafe(id)}`;

/** Records of the commits in `history`, or reached through this clone's links from one of them
 * (`linked`), that the remote does not have in this version, of commits made in team mode
 * (teamCommit): work recorded before the policy file was committed is not sent. */
function unpushedRecords(project: string, policy: Policy, refs: Map<string, string>, history: Set<string>, linked: Set<string>): { ref: string; sha: string; record: CommitRecord }[] {
  return [...listRefs(project, 'refs/wisdom/records/')].flatMap(([ref, sha]) => {
    const commit = ref.slice('refs/wisdom/records/'.length);
    if (!(history.has(commit) || linked.has(commit)) || refs.get(remoteRef(policy.repoId, ref)) === sha || !teamCommit(project, commit)) return [];
    const bytes = readFile(project, ref, 'record.json');
    return bytes ? [{ ref, sha, record: JSON.parse(bytes.toString('utf8')) as CommitRecord }] : [];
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
function pushedRecords(project: string, policy: Policy, refs: Map<string, string>, history: Set<string>, linked: Set<string>): CommitRecord[] {
  return [...listRefs(project, 'refs/wisdom/records/')].flatMap(([ref]) => {
    const commit = ref.slice('refs/wisdom/records/'.length);
    if (!(history.has(commit) || linked.has(commit)) || !refs.has(remoteRef(policy.repoId, ref))) return [];
    const bytes = readFile(project, ref, 'record.json');
    try { return bytes ? [JSON.parse(bytes.toString('utf8')) as CommitRecord] : []; } catch { return []; }
  });
}

/** A new version of one session on its ref: the redacted share file, and who recorded it. */
function sessionVersion(captures: SessionStore, project: string, dataDir: string, policy: Policy, id: string): { ref: string; sha: string; changed: boolean; note?: string } {
  const me = recorderId(dataDir);
  const ref = sessionRef(sessionKey(me, id));
  const parent = resolve(project, ref);
  const lastSeq = captures.database.lastSeq(id);
  const previous = parent ? readFile(project, parent, 'meta.json') : undefined;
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
    const sha = commitFiles(project, { 'session.wisdom-share': fs.readFileSync(file), 'meta.json': JSON.stringify(meta, null, 2) + '\n' },
      `wisdom session ${id}`, parent);
    setRef(project, ref, sha);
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
  const onRemote = remoteSha && (() => { try { git(project, ['cat-file', '-e', `${remoteSha}^{commit}`]); return true; } catch { return false; } })();
  let versions: string[];
  try { versions = gitText(project, ['rev-list', ref, ...(onRemote ? [`^${remoteSha}`] : [])]).split('\n').filter(Boolean); }
  catch { return 0; }
  if (!versions.some(version => scanSecrets(readFile(project, version, 'record.json')?.toString('utf8') ?? '').length)) return 0;
  const found = new Map<string, string>();
  const latest = JSON.parse(readFile(project, ref, 'record.json')!.toString('utf8'));
  const clean = redactStrings(latest, found);
  setRef(project, ref, commitFiles(project, { 'record.json': JSON.stringify(clean, null, 2) + '\n' },
    `wisdom record, ${found.size} possible secret(s) redacted before push`, onRemote ? remoteSha : undefined));
  return found.size;
}

export interface PushResult { remote: string;
  /** `heldBack`: the short cause, when the session was not pushed and Wisdom retries it at the next push. */
  sessions: { id: string; state: string; heldBack?: string }[]; records: number; missing: string[];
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
export function push(captures: SessionStore, dataDir: string, remoteName?: string, tips?: string[]): PushResult {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const remote = remoteName ?? policy.remote ?? 'origin';
  const me = recorderId(dataDir);
  const refs = remoteRefs(project, remote, policy);
  const history = pushHistory(project, tips);
  // The links a teammate sent for these commits, so the records behind a rewrite of theirs are found.
  fetchOnly(project, remote, refs, [...history].map((commit): Spec => [`refs/wisdom/${policy.repoId}/links/${commit}`, `${FETCHED_LINKS}${commit}`]));
  const linked = linkedCommits(project, history);
  // Only what this push is about: the deletion list, and the remote's versions of these commits'
  // records, so a version redacted here goes on top of the remote's.
  const base = `refs/wisdom/${policy.repoId}/`;
  const lost: string[] = [];
  const recordRefsOf = [...history, ...linked].map((commit): Spec => [`${base}records/${commit}`, `${FETCHED_RECORDS}${commit}`]);
  fetchOnly(project, remote, refs, [[`${base}deleted`, DELETED], ...recordRefsOf], lost);
  let changed = new Set(changedOnRemote(project, policy, refs, [...history, ...linked]));
  const toSend = (now: Map<string, string>) => unpushedRecords(project, policy, now, history, linked).filter(({ ref }) => !changed.has(ref.slice('refs/wisdom/records/'.length)));
  const linkRefs = unpushedLinks(project, policy, refs, history);
  let linksFailed: string | undefined;
  if (linkRefs.length) {
    try { git(project, ['push', '--quiet', '--no-verify', remote, ...linkRefs.map(ref => `${ref}:${remoteRef(policy.repoId, ref)}`)]); }
    catch (error) { linksFailed = gitError(error); }
  }
  const deleted = new Set(readDeleted(project).map(d => d.key));
  let records = toSend(refs);
  const own = new Set(captures.database.manifests().map(m => m.captureId));
  const mine = (record: CommitRecord) => record.sessions.filter(s => (s.recorder ?? me) === me && own.has(s.id)).map(s => s.id);
  // A session held back at an earlier push (the project's check refused it, or could not run)
  // while its record went: a record on the remote names it, the remote lacks it. Each push
  // tries it again, until it goes or the team deletes it.
  const onRemote = (id: string) => refs.has(remoteRef(policy.repoId, sessionRef(sessionKey(me, id))));
  const heldBack = new Set(pushedRecords(project, policy, refs, history, linked).flatMap(mine).filter(id => !onRemote(id) && !deleted.has(sessionKey(me, id))));
  const wanted = [...new Set([...records.flatMap(({ record }) => mine(record)), ...heldBack])];
  const sessions: PushResult['sessions'] = [];
  const specs: string[] = [];
  for (const id of wanted) {
    if (deleted.has(sessionKey(me, id))) { sessions.push({ id, state: 'deleted by the team, not pushed' }); continue; }
    const version = sessionVersion(captures, project, dataDir, policy, id);
    if (!version.sha) { sessions.push({ id, state: `not pushed: ${version.note}`, heldBack: version.note }); continue; }
    const target = remoteRef(policy.repoId, version.ref);
    if (refs.get(target) !== version.sha) specs.push(`${version.ref}:${target}`);
    sessions.push({ id, state: [version.changed ? 'new version' : 'unchanged', version.note].filter(Boolean).join(', ') });
  }
  if (specs.length) {
    try { git(project, ['push', '--quiet', '--no-verify', remote, ...specs]); }
    catch (error) { throw new Error(`Sessions could not be pushed to ${remote}, so no records were pushed: ${gitError(error)}`); }
  }
  let recordRedactions = 0;
  let sent = 0;
  let listed = refs;
  for (let attempt = 0; records.length; attempt++) {
    for (const { ref } of records) recordRedactions += redactRecord(project, ref, listed.get(remoteRef(policy.repoId, ref)));
    try {
      git(project, ['push', '--quiet', '--no-verify', remote, ...records.map(({ ref }) => `${ref}:${remoteRef(policy.repoId, ref)}`)]);
      // What the remote holds now: from here on, a passing guide in it is final.
      const here = listRefs(project, 'refs/wisdom/records/'), beside = listRefs(project, FETCHED_RECORDS), finals = listRefs(project, FINAL_RECORDS);
      setRefs(project, records.flatMap(({ ref }) => {
        const commit = ref.slice('refs/wisdom/records/'.length), sha = here.get(ref)!;
        const to = `${FETCHED_RECORDS}${commit}`, final = `${FINAL_RECORDS}${commit}`;
        return [{ ref: to, sha, old: beside.get(to) }, ...(passed(recordAt(project, sha)?.guide) ? [{ ref: final, sha, old: finals.get(final) }] : [])];
      }));
      sent += records.length;
      break;
    } catch (error) {
      // Someone's push came first: settle with what they sent, and try once more.
      if (attempt) throw new Error(`Records could not be pushed to ${remote}: ${gitError(error)}`);
      const asked = new Map(records.map(({ ref }) => [ref, remoteRef(policy.repoId, ref)]));
      listed = remoteRefs(project, remote, policy);
      fetchOnly(project, remote, listed, recordRefsOf, lost);
      changed = new Set(changedOnRemote(project, policy, listed, [...history, ...linked]));
      sent += [...asked].filter(([ref, to]) => listed.get(to) === resolve(project, ref)).length;
      records = toSend(listed);
    }
  }
  // Ready check: every session a pushed record names is on the remote.
  const after = remoteRefs(project, remote, policy);
  const missing = [...new Set(records.flatMap(({ record }) => record.sessions.map(s => sessionKey(s.recorder ?? me, s.id))))]
    .filter(key => !after.has(remoteRef(policy.repoId, sessionRef(key))));
  return { remote, sessions, records: sent, missing, lost: [...new Set(lost)], changed: [...changed], recordRedactions, links: linksFailed ? 0 : linkRefs.length, ...(linksFailed ? { linksFailed } : {}) };
}

interface Imports { [key: string]: { commit: string; shareId: string } }
const importsFile = teamImportsFile;

/** `wisdom team fetch`: only what this clone's own branches reach (policy 5.22): their commits'
 * records and links, the records those links lead to, and the teammates' sessions those records
 * name, which become read-only copies here (a newer version replaces the older one). The
 * deletion list comes whole and is applied whole, whatever the branches reach (policy 5.18). */
export function fetchTeam(captures: SessionStore, library: SharedLibrary, dataDir: string, remoteName?: string):
  { imported: string[]; removed: string[]; notRemoved: number; records: number; sharesKept: { session: string; share: string }[] } {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const remote = remoteName ?? policy.remote ?? 'origin';
  const me = recorderId(dataDir);
  library.finishRemovals();
  const refs = remoteRefs(project, remote, policy);
  const base = `refs/wisdom/${policy.repoId}/`;
  fetchOnly(project, remote, refs, [[`${base}deleted`, DELETED]]);
  const deleted = new Set(readDeleted(project).map(d => d.key));
  // The person's own branches, not their copies of the remote's: a merged pull request's records
  // come once they pull main, as git itself works.
  let branches: string[] = [];
  try { branches = gitText(project, ['rev-list', '--branches']).split('\n').filter(Boolean); } catch { /* no commit yet */ }
  const reached = fetchRecordsOf(project, remote, policy, refs, branches);
  const kept = recordRefs(project);
  const keys = new Set<string>();
  for (const commit of reached) {
    const ref = kept.get(commit);
    const bytes = ref ? readFile(project, ref, 'record.json') : undefined;
    let record: CommitRecord | undefined;
    try { record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined; } catch { record = undefined; }
    for (const s of record?.sessions ?? []) if (s.recorder && s.recorder !== me) keys.add(sessionKey(s.recorder, s.id));
  }
  fetchOnly(project, remote, refs, [...keys].filter(key => !deleted.has(key)).map((key): Spec => [`${base}sessions/${key}`, `${FETCHED}${key}`]));
  const imports: Imports = fs.existsSync(importsFile(dataDir)) ? JSON.parse(fs.readFileSync(importsFile(dataDir), 'utf8')) : {};
  const imported: string[] = [], removed: string[] = [];
  const sharesKept: { session: string; share: string }[] = [];
  for (const [ref, sha] of listRefs(project, FETCHED)) {
    const key = ref.slice(FETCHED.length);
    if (key.startsWith(`${me}/`) || deleted.has(key) || imports[key]?.commit === sha) continue;
    const bytes = readFile(project, sha, 'session.wisdom-share');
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
    deleteRef(project, `${FETCHED}${key}`);
    if (key.startsWith(`${me}/`)) deleteRef(project, sessionRef(key));
  }
  writeJson(importsFile(dataDir), imports);
  return { imported, removed, notRemoved: library.pending.length, records: listRefs(project, 'refs/wisdom/records/').size, sharesKept };
}

/** Add keys to the team's deletion list and remove their refs from the remote. The list is
 * shared, so another clone cannot push a deleted session back. */
function deleteKeys(project: string, remote: string, policy: Policy, keys: string[], reason: Deleted['reason']): void {
  if (!keys.length) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refs = fetchRefs(project, remote, policy);
    const list = readDeleted(project);
    const known = new Set(list.map(d => d.key));
    const now = new Date().toISOString();
    for (const key of keys) if (!known.has(key)) list.push({ key, deletedAt: now, reason });
    const parent = resolve(project, DELETED);
    const sha = commitFiles(project, { 'deleted.json': JSON.stringify(list, null, 2) + '\n' }, `wisdom: ${reason} ${keys.length} session(s)`, parent);
    const specs = [`${sha}:refs/wisdom/${policy.repoId}/deleted`,
      ...keys.map(key => remoteRef(policy.repoId, sessionRef(key))).filter(ref => refs.has(ref)).map(ref => `:${ref}`)];
    try { git(project, ['push', '--quiet', '--no-verify', remote, ...specs]); }
    catch (error) { if (attempt) throw new Error(`The deletion could not be pushed: ${gitError(error)}`); continue; }
    setRef(project, DELETED, sha);
    for (const key of keys) { deleteRef(project, `${FETCHED}${key}`); deleteRef(project, sessionRef(key)); }
    return;
  }
}

/** `wisdom team delete <session>`: by its ID, a prefix, or its full key (recorder/session). */
export function deleteTeamSession(captures: SessionStore, dataDir: string, name: string, remoteName?: string): string {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const remote = remoteName ?? policy.remote ?? 'origin';
  const refs = fetchRefs(project, remote, policy);
  const prefix = `refs/wisdom/${policy.repoId}/sessions/`;
  const keys = [...refs.keys()].filter(ref => ref.startsWith(prefix)).map(ref => ref.slice(prefix.length));
  const matches = keys.filter(key => key === name || key.split('/')[1] === refSafe(name) || (name.length >= 8 && key.split('/')[1]?.startsWith(name)));
  if (matches.length !== 1) throw new Error(matches.length ? `"${name}" matches ${matches.length} pushed sessions: ${matches.join(', ')}. Use the full key.` : `No pushed session matches "${name}".`);
  deleteKeys(project, remote, policy, matches, 'deleted');
  return matches[0];
}

/** `wisdom team prune`: remove pushed sessions older than the policy's retention, keeping any
 * a pushed record still names when the policy says so. */
export function prune(captures: SessionStore, remoteName?: string, now = Date.now()): string[] {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  if (!policy.retentionDays) throw new Error('wisdom-team.yaml sets no retentionDays, so nothing is pruned.');
  const remote = remoteName ?? policy.remote ?? 'origin';
  fetchRefs(project, remote, policy);
  const referenced = new Set<string>();
  if (policy.keepReferenced !== false) {
    for (const [ref] of listRefs(project, 'refs/wisdom/records/')) {
      const bytes = readFile(project, ref, 'record.json');
      const record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined;
      for (const s of record?.sessions ?? []) if (s.recorder) referenced.add(sessionKey(s.recorder, s.id));
    }
  }
  const cutoff = now - policy.retentionDays * 86_400_000;
  const old = [...listRefs(project, FETCHED)].flatMap(([ref, sha]) => {
    const key = ref.slice(FETCHED.length);
    const meta = readFile(project, sha, 'meta.json');
    const startedAt = meta ? Date.parse(JSON.parse(meta.toString('utf8')).startedAt) : NaN;
    return Number.isFinite(startedAt) && startedAt < cutoff && !referenced.has(key) ? [key] : [];
  });
  deleteKeys(project, remote, policy, old, 'retention');
  return old;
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

export function prCheck(cwd: string, range: string, remoteName?: string): { ok: boolean; text: string; commits: CheckedCommit[] } {
  const policy = policyOrThrow(cwd);
  const remote = remoteName ?? policy.remote ?? 'origin';
  if (range.startsWith('-')) throw new Error(`"${range}" is not a range.`);
  const refs = remoteRefs(cwd, remote, policy);
  const commits = gitText(cwd, ['rev-list', '--no-merges', '--reverse', range]).split('\n').filter(Boolean);
  // Only what the range is about (policy 5.22): its commits' records and links, and the records
  // those links lead to. Never a session: the remote's list says whether each one is there.
  fetchRecordsOf(cwd, remote, policy, refs, commits);
  // A commit whose links lead to no record, and whose message names records not here (its
  // Wisdom-Record lines, the backup), can find them only by reading every record: then every
  // record comes, no session.
  const carried = [...new Set(commits.flatMap(sha => {
    const text = recordText(cwd, sha);
    let own: CommitRecord | undefined;
    try { own = text ? JSON.parse(text) as CommitRecord : undefined; } catch { own = undefined; }
    if (readLink(cwd, sha) && ((own && explainsAll(own)) || followLinks(cwd, sha)?.some(found => found.record))) return [];
    const ownId = own?.recordId;
    return recordIds(cwd, sha).filter(id => id !== ownId);
  }))];
  const namedHere = new Set(recordsWithIds(cwd, carried).map(found => (JSON.parse(found.text) as CommitRecord).recordId));
  if (carried.some(id => !namedHere.has(id))) fetchAllRecords(cwd, remote, policy, refs);
  const lines: string[] = [];
  const checked: CheckedCommit[] = [];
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
    const own = recordText(cwd, sha);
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
      const record = JSON.parse(text) as CommitRecord;
      const agent = agentWork(record);
      const missing = record.sessions.filter(s => s.recorder && !refs.has(remoteRef(policy.repoId, sessionRef(sessionKey(s.recorder, s.id))))).map(s => s.id);
      // The guide to write is the older commit's: the commit checked may have no agent work of its own.
      const of = record.commit.sha === sha ? '' : `, in ${record.commit.sha.slice(0, 12)}, which it came from`;
      const found = [
        ...(agent && !record.guide && policy.requireGuides !== false ? [`agent work without a guide${record.guideMissing ? ` (${record.guideMissing})` : ''}${of}`] : []),
        ...(agent && record.guide?.problems.length ? [`the guide did not pass its check: ${problemSummary(record.guide.problems)}${of}`] : []),
        ...missing.map(id => `session ${id.slice(0, 8)} is not on ${remote}`),
      ];
      problems += found.length;
      entry.problems.push(...found);
      if (agent && record.guide && passed(record.guide)) (entry.guides ??= []).push(plainWritten(record.guide) ? 'plain' : 'model');
      lines.push(`    ${found.length ? found.join(' · ') : [agent ? 'agent work' : 'no agent work recorded', record.guide ? `guide by ${record.guide.writer}` : '', `${record.sessions.length} sessions`].filter(Boolean).join(' · ')}`);
    }
    if (problems) failed++;
  }
  const notes = [...guideWarnings(checked).map(line => `warning: ${line}`), ...fixes(checked).map(line => `to fix ${line}`)];
  if (notes.length) lines.push('', ...notes);
  lines.unshift(`${commits.length} commits · ${failed ? `${failed} need attention` : 'all good'}`, '');
  return { ok: !failed, text: lines.join('\n'), commits: checked };
}
