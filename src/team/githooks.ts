import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { attribute } from '../commit-rules/attribution.js';
import { ReadStore } from '../storage/readstore.js';
import { startDetached } from '../service/client.js';
import { agentWork, readCommit, type CommitRecord, type RecordGuide } from './commits.js';
import { git, gitIdentity, gitText, oldPolicyNote, patchId, readPolicy, recordIds, recorderId, teamCommit, type Policy } from './gitrefs.js';
import { commitData } from '../commit-data/index.js';
import { bin } from './hookfiles.js';
import { writeGuide } from './writer.js';
import { modelOn } from './guides.js';
import { readIgnored } from './plain.js';
import { plainWritten } from './writer.js';
import { problemSummary, writtenBy } from './plain.js';
import { bring, finalGuide, passed, push, pushHistory, pushLinks, teamIndex, type PushResult } from './team.js';
import { parseRewrites, writeLink } from './links.js';
import { StoreMissing } from './team-store/index.js';

export { HOOKS, hooksDir, hooksInstalled, hookStates, installHooks, LOCAL_HOOKS, postCommitInstalled, removeHooks } from './hookfiles.js';

/** What git gave the hook on stdin; empty when there is none. */
function readStdin(): string {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

/** Team mode's git hooks, copying the infrastructure Entire proved, with four hooks:
 *
 *   prepare-commit-msg  adds `Wisdom-Record: r-…` to every commit message, a readable backup
 *                       link that can survive amend, rebase and a squash merge on the server
 *   post-commit         starts a background job that keeps the commit's record and has the
 *                       guide written; the commit itself never waits
 *   post-rewrite        after an amend or a rebase, keeps a link from each new commit to the
 *                       commits it came from, as git reports them (links.ts)
 *   pre-push            waits for those jobs, writes any guide still missing, then pushes the
 *                       links, the sessions and the records along with the person's own push
 *
 * They go into whatever folder git runs hooks from (core.hooksPath included). A hook already
 * there is kept and run first, as `<name>.pre-wisdom`. A hooks folder the repository tracks
 * (Husky's `.husky/`) is shared with the team, so Wisdom does not write into it. None of them
 * ever fails a commit or a push: CI is where a missing guide is enforced.
 *
 * In local mode there are none, unless the person runs `wisdom guide model on`: then only
 * post-commit, so a model writes a guide after each commit. The commit message stays as it
 * is, and nothing is pushed: the record and its guide live in this clone's refs/wisdom.
 */

// ---------- running them ----------

const jobsDir = (dataDir: string) => path.join(dataDir, 'jobs');
/** A job alive longer than this is stuck; one not started within JOB_START_MS never will be. */
const JOB_STALE_MS = 10 * 60_000;
const JOB_START_MS = 30_000;
/** How long `git push` waits for jobs still writing guides. */
const PUSH_WAIT_MS = 5 * 60_000;
/** A dead job is started again this many times in all; after that pre-push or `wisdom guide <commit>` finishes it. */
const MAX_ATTEMPTS = 3;
/** A record kept this long after its commit is labelled `later`. */
const LATE_MS = 2 * 60_000;

/** One commit's job, in `.wisdom/jobs/<sha>`: when it was started, how often, and, once its
 * process runs, that process's ID, so a job that died is told apart from one still running. */
export interface Job { sha: string; at: string; attempts: number; pid?: number;
  /** As they were at the commit (live tests 4.9, 6.3): the person's guide switch and the
   * policy's writer. Flipping either right after a commit does not change that commit's guide. */
  settings?: JobSettings }
export interface JobSettings { guides: boolean; writer?: Policy['guides'] }

/** The guide switch and writer now, for a job about to start. */
function settingsNow(project: string, dataDir: string): JobSettings {
  const policy = readPolicy(project);
  return { guides: modelOn(dataDir), ...(policy?.guides ? { writer: policy.guides } : {}) };
}

function readJob(dataDir: string, sha: string): Job | undefined {
  const file = path.join(jobsDir(dataDir), sha);
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  try { const job = JSON.parse(text); if (job && typeof job.at === 'string') return { attempts: 1, ...job, sha }; } catch { /* the older form */ }
  // A job file written before 2026-11-13 holds only the time it was made.
  return { sha, at: text.trim() || new Date().toISOString(), attempts: 1 };
}

function writeJob(dataDir: string, job: Job): void {
  fs.mkdirSync(jobsDir(dataDir), { recursive: true });
  fs.writeFileSync(path.join(jobsDir(dataDir), job.sha), JSON.stringify(job));
}

const dropJob = (dataDir: string, sha: string) => fs.rmSync(path.join(jobsDir(dataDir), sha), { force: true });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; }
}

/** The commit jobs here, running (its process is alive, or it is still starting) or dead (it
 * never started, its process is gone, or it is stuck). A dead job never holds anything up. */
export function jobs(dataDir: string): { running: Job[]; dead: Job[] } {
  const running: Job[] = [], dead: Job[] = [];
  const dir = jobsDir(dataDir);
  for (const sha of fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^[0-9a-f]{40,64}$/.test(name)) : []) {
    const job = readJob(dataDir, sha);
    if (!job) continue;
    const age = Date.now() - Date.parse(job.at);
    (job.pid ? alive(job.pid) && age < JOB_STALE_MS : age < JOB_START_MS) ? running.push(job) : dead.push(job);
  }
  return { running, dead };
}

/** Start a commit's job, detached, so it outlives the commit, the agent's shell and its session. */
function startJob(dataDir: string, sha: string, attempts: number, settings?: JobSettings): void {
  writeJob(dataDir, { sha, at: new Date().toISOString(), attempts, ...(settings ? { settings } : {}) });
  startDetached([bin, 'githook', 'record', '--data', dataDir, sha]);
}

/** Start again each job that died, up to MAX_ATTEMPTS in all. Run after each commit and on the
 * daemon's timer. Past that, pre-push or `wisdom guide <commit>` keeps the record. */
export function retryJobs(dataDir: string): string[] {
  const retried: string[] = [];
  for (const job of jobs(dataDir).dead) if (job.attempts < MAX_ATTEMPTS) { startJob(dataDir, job.sha, job.attempts + 1, job.settings); retried.push(job.sha); }
  return retried;
}

/** One line per job in `.wisdom/jobs.log`, appended and closed at once, so jobs never block each other. */
function jobLine(dataDir: string, line: string): void {
  try { fs.appendFileSync(path.join(dataDir, 'jobs.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* the log is a convenience */ }
}

function jobSummary(record: CommitRecord, started: number, how: string): string {
  const guide = record.guide;
  const written = guide ? `guide by ${writtenBy(guide)}, ${guide.problems.length ? `check: ${problemSummary(guide.problems)}` : 'check passed'}`
    + `${guide.seconds !== undefined ? `, writer ${guide.seconds} s` : ''}${guide.costUsd !== undefined ? `, $${guide.costUsd.toFixed(4)}` : ''}`
    : record.guideMissing ? `no guide: ${record.guideMissing}` : agentWork(record) ? 'no guide stored' : 'no guide (no agent work)';
  return `${record.commit.sha.slice(0, 12)} ${how} · record ${record.made === 'later' ? 'kept later' : 'kept'} · ${written} · ${Math.round((Date.now() - started) / 1000)} s`;
}

/** Store a commit's record as a new version of its ref, on top of the one before. */
function keepRecord(project: string, sha: string, record: CommitRecord): void {
  const records = commitData(project).records;
  records.put(sha, JSON.stringify(record, null, 2) + '\n', `wisdom record for ${sha}`, records.version('own', sha));
}

/** Keep a guide just written, or why there is none. The writer can take minutes, so the record is
 * read again: whatever came to it meanwhile stays, and only the guide is added. `replace`: over a
 * guide already there (wisdom guide <commit>). Returns the record as it now is. */
function keepGuide(project: string, sha: string, written: { guide?: RecordGuide; missing?: string }, policy: Policy | undefined, replace: boolean): CommitRecord {
  const record = JSON.parse(commitData(project).records.read('own', sha)!.toString('utf8')) as CommitRecord;
  if (record.guide && (!replace || (policy && finalGuide(project, sha)))) return record;
  if (written.guide) {
    const by = policy && policy.identity !== false ? gitIdentity(project)?.name : undefined;
    record.guide = { ...written.guide, ...(by ? { by } : {}) };
    delete record.guideMissing;
  } else if (written.missing) record.guideMissing = written.missing;
  keepRecord(project, sha, record);
  return record;
}

/** Keep the record for one commit, unless one is kept already, then have its guide written
 * and kept with it, unless it has one. `guide: false` keeps the record only. */
export function recordCommit(dataDir: string, sha: string, options: { guide?: boolean; settings?: JobSettings } = {}): CommitRecord {
  const project = path.dirname(dataDir);
  const current = readPolicy(project);
  // The writer as it was at the commit, when the job carries it.
  const policy = current && options.settings ? { ...current, guides: options.settings.writer } : current;
  const store = new ReadStore(dataDir);
  try {
    const kept = commitData(project).records.read('own', sha);
    let record: CommitRecord;
    if (kept) record = JSON.parse(kept.toString('utf8')) as CommitRecord;
    else {
      const commit = readCommit(project, sha);
      const made = Date.now() - Date.parse(commit.committedAt) > LATE_MS ? 'later' : 'commit';
      record = attribute(store, store.database.revision, project, commit, { made, recorder: recorderId(dataDir) });
      // Only team mode adds the link line; in local mode a line in the message was carried
      // from another commit (a squash), and names that one.
      if (policy) record.recordId = recordIds(project, sha)[0];
      const id = patchId(project, sha);
      if (id) record.patchId = id;
      keepRecord(project, sha, record);
    }
    if (options.guide !== false && !record.guide && !record.guideMissing) {
      const written = writeGuide(store, record, dataDir, policy, options.settings?.guides ?? modelOn(dataDir));
      if (written.guide || written.missing) record = keepGuide(project, sha, written, policy, false);
    }
    return record;
  } finally { store.close(); }
}

/** A commit this person made here: one parent, and git's committer email is theirs. */
function madeHere(project: string, sha: string): boolean {
  const [parents, committer] = gitText(project, ['log', '-1', '--format=%P%n%ce', sha]).split('\n');
  if (parents.trim().split(' ').filter(Boolean).length !== 1) return false;
  let me = '';
  try { me = gitText(project, ['config', 'user.email']); } catch { /* no identity set */ }
  return !me || committer === me;
}

/** `wisdom guide <commit>`: write the guide of one commit now, from its kept record and the window
 * stored in it, in any mode: by a model with `--model` or when the person enabled it, else plain.
 * `ignore` leaves whole sessions out, for this writing only. A plain guide never replaces a model's
 * that passed. It replaces a guide already there, as a new
 * version of the record's ref, unless that guide passed its check and was pushed: then it is
 * final (policy 6.12). While it writes it is a job like the one after a commit, so a push waits
 * for it and a second writer is refused. A commit of yours whose job after the commit died gets its
 * record kept now (`record kept later`). It refuses, and writes nothing, when the commit has
 * no record and is not yours, has no agent work, or a session it must read is no longer here. */
export async function guideCommit(dataDir: string, ref: string, options: { model?: boolean; ignore?: string[] } = {}): Promise<CommitRecord> {
  const project = path.dirname(dataDir);
  let sha: string;
  try { sha = gitText(project, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); } catch { throw new Error(`${ref} is not a commit here.`); }
  const short = sha.slice(0, 12);
  const policy = readPolicy(project);
  for (let waited = 0; waited < 2_000 && jobs(dataDir).running.some(job => job.sha === sha); waited += 100) sleep(100);
  if (jobs(dataDir).running.some(job => job.sha === sha)) throw new Error(`A guide is already being written for ${short}. Read it in a moment: wisdom glance --commit ${short}`);
  if (policy) {
    // Ask the remote what it holds. Where it cannot be asked, what this clone last saw decides,
    // and a final guide there still wins at the next push.
    try {
      const { remote, index } = await teamIndex(project, policy);
      await bring(project, remote, index, [{ kind: 'record', id: sha }]);
    } catch { /* offline, or no such remote */ }
    const final = finalGuide(project, sha);
    if (final) throw new Error(`${short} already has a guide, by ${writtenBy(final)}${final.by ? ` for ${final.by}` : ''}, ${final.writtenAt.slice(0, 16).replace('T', ' ')}Z. It passed its check and was pushed, so it is final.`);
  }
  const records = commitData(project).records;
  let bytes = records.read('own', sha);
  if (!bytes && madeHere(project, sha)) {
    recordCommit(dataDir, sha, { guide: false });
    dropJob(dataDir, sha);
    bytes = records.read('own', sha);
  }
  if (!bytes) throw new Error(`No record was kept for ${short}: Wisdom keeps one for the commits you make while it records. `
    + `wisdom glance --commit ${short} works out its pieces now, but a guide needs the kept record and its window.`);
  const record = JSON.parse(bytes.toString('utf8')) as CommitRecord;
  if (!agentWork(record)) throw new Error(`${short} has no recorded agent work, so there is nothing for a guide to explain.`);
  const ignored = readIgnored(record, options.ignore ?? []);
  const model = options.model ?? modelOn(dataDir);
  if (!model && record.guide && passed(record.guide) && !plainWritten(record.guide)) throw new Error(`${short} has a guide by ${writtenBy(record.guide)}, and a plain one does not replace it. Have a model write it again: wisdom guide ${short} --model`);
  const store = new ReadStore(dataDir);
  try {
    const here = new Set(store.database.manifests().map(m => m.captureId));
    const gone = record.sessions.filter(session => !here.has(session.id) && !ignored.some(entry => entry.session === session.id)).map(session => session.id);
    if (gone.length) throw new Error(`No guide written: the guide must read ${gone.length === 1 ? 'session' : 'sessions'} ${gone.join(', ')}, `
      + `which ${gone.length === 1 ? 'is' : 'are'} no longer recorded here (deleted, or made on another machine). The record stays as it is.`);
    writeJob(dataDir, { sha, at: new Date().toISOString(), attempts: 1, pid: process.pid });
    const { guide, missing } = writeGuide(store, record, dataDir, policy, model, ignored);
    if (!guide) throw new Error(`No guide written: ${missing ?? 'the writer gave none'}. The record stays as it is.`);
    if (passed(record.guide) && !passed(guide)) throw new Error(`The new guide did not pass its check (${problemSummary(guide.problems)}), so the one already there stays.`);
    const kept = keepGuide(project, sha, { guide }, policy, true);
    if (kept.guide?.text !== guide.text) throw new Error(`${short} got a final guide from the remote while this one was written, so that one stays.`);
    return kept;
  } finally { dropJob(dataDir, sha); store.close(); }
}

/** Keep the record and guide of each commit whose job died, here and now (pre-push). */
function finishDeadJobs(dataDir: string, log: (line: string) => void): void {
  for (const job of jobs(dataDir).dead) {
    const started = Date.now();
    try { jobLine(dataDir, jobSummary(recordCommit(dataDir, job.sha, { settings: job.settings }), started, 'finished at push (its job had died)')); }
    catch (error) { log(`Wisdom could not keep the record of ${job.sha.slice(0, 12)}: ${error instanceof Error ? error.message : error}`); }
    finally { dropJob(dataDir, job.sha); }
  }
}

/** Records reachable from HEAD that have agent work and neither a guide nor a reason for none,
 * and no job still writing one. */
/** Commits of `history` (the push's, pushHistory) whose record still has no guide. */
function waitingForGuides(project: string, running: string[], history: Set<string>): string[] {
  const records = commitData(project).records;
  return [...records.list('own')].flatMap(([commit, version]) => {
    // Records of commits from before team mode was turned on are not pushed, so they get no guide here either.
    if (!history.has(commit) || running.includes(commit) || !teamCommit(project, commit)) return [];
    const bytes = records.at(version);
    const record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined;
    return record && agentWork(record) && !record.guide && !record.guideMissing ? [commit] : [];
  });
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---------- the links outbox ----------

/** Links a push could not send stay in this clone's refs: the outbox is simply "links here the
 * remote lacks". This file only says a retry is due, and which process is doing it, so the next
 * commit does not start a second one. */
const outboxFile = (dataDir: string) => path.join(dataDir, 'links-outbox.json');
/** `tips`: the commits of the pushes whose links wait (git's pre-push list), so the retry sends
 * only theirs; absent when a push had no list, and then the retry goes by HEAD. */
interface Outbox { since: string; cause: string; attempts: number; pid?: number; tips?: string[] }
/** How long the background retry waits before each attempt. */
const LINK_RETRY_MS = [30_000, 120_000, 600_000];

export function readOutbox(dataDir: string): Outbox | undefined {
  try { return JSON.parse(fs.readFileSync(outboxFile(dataDir), 'utf8')) as Outbox; } catch { return undefined; }
}

/** Note that links are waiting, and start the background retry unless one is running. `tips`:
 * the commits of the push whose links could not go, added to those already waiting. */
export function queueLinks(dataDir: string, cause: string, tips?: string[]): void {
  const before = readOutbox(dataDir);
  const all = before?.tips || tips ? [...new Set([...before?.tips ?? [], ...tips ?? []])] : undefined;
  if (before?.pid && alive(before.pid)) {
    // The retry running reads the file before each attempt: it takes these commits too.
    if (all && all.length !== (before.tips?.length ?? 0)) fs.writeFileSync(outboxFile(dataDir), JSON.stringify({ ...before, tips: all }));
    return;
  }
  fs.writeFileSync(outboxFile(dataDir), JSON.stringify({ since: before?.since ?? new Date().toISOString(), cause, attempts: before?.attempts ?? 0, ...(all ? { tips: all } : {}) }));
  startDetached([bin, 'githook', 'links', '--data', dataDir]);
}

/** What git's pre-push hook reads on stdin, one `<local ref> <local sha> <remote ref> <remote sha>`
 * per ref being pushed: the local commits pushed (a deleted ref gives none). Undefined when git
 * gave no list (nothing to update, or a hook installed before the list was passed on). */
export function parsePushed(input: string): string[] | undefined {
  const lines = input.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 4 && /^[0-9a-f]{40,64}$/.test(parts[1]));
  if (!lines.length) return undefined;
  return [...new Set(lines.map(parts => parts[1]).filter(sha => !/^0+$/.test(sha)))];
}

/** One attempt to send the waiting links. Clears the outbox when nothing is left to send. */
export async function sendQueuedLinks(dataDir: string): Promise<{ sent: number } | { failed: string }> {
  const project = path.dirname(dataDir);
  try {
    const { links } = await pushLinks(project, undefined, readOutbox(dataDir)?.tips);
    fs.rmSync(outboxFile(dataDir), { force: true });
    jobLine(dataDir, `links outbox · ${links} link${links === 1 ? '' : 's'} sent`);
    return { sent: links };
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    const box = readOutbox(dataDir);
    if (box) fs.writeFileSync(outboxFile(dataDir), JSON.stringify({ ...box, cause, attempts: box.attempts + 1 }));
    jobLine(dataDir, `links outbox · not sent: ${cause}`);
    return { failed: cause };
  }
}

/** What a push says about records it did not send over the remote's. */
export function pushNotes(result: Pick<PushResult, 'lost' | 'changed' | 'remote'>): string[] {
  const names = (commits: string[]) => commits.map(commit => commit.slice(0, 12)).join(', ');
  return [
    ...(result.lost.length ? [`${names(result.lost)} already had a final guide on ${result.remote}, so that one stays and yours was dropped.`] : []),
    ...(result.changed.length ? [`the record of ${names(result.changed)} on ${result.remote} was changed after its guide was final. This clone keeps the one it saw first and pushes nothing over it.`] : []),
  ];
}

/** `wisdom githook <name>`: what each hook does. It never throws: a hook must not fail git.
 * `input` is what git gave the hook on stdin (post-rewrite's old and new shas, pre-push's refs
 * being pushed); read here when not given. */
export async function runGitHook(name: string, args: string[], dataDir: string, log: (line: string) => void = line => process.stderr.write(line + '\n'), input?: string): Promise<void> {
  const project = path.dirname(dataDir);
  try {
    // Local mode runs only what `wisdom guide model on` installed: the job after each commit. A job
    // goes by the switch as it was at its commit.
    const snapshot = name === 'record' && args[0] ? readJob(dataDir, args[0])?.settings : undefined;
    if (!readPolicy(project) && !((name === 'post-commit' && modelOn(dataDir)) || (name === 'record' && (snapshot?.guides ?? modelOn(dataDir))))) {
      if (name === 'record' && args[0]) dropJob(dataDir, args[0]);
      // Hooks a 0.6.0-beta.0 team setup installed still run: say once per push why nothing goes.
      const old = name === 'pre-push' ? oldPolicyNote(project) : undefined;
      if (old) log(`Wisdom: ${old}`);
      return;
    }
    if (name === 'prepare-commit-msg') {
      const [file, source] = args;
      if (!file || source === 'merge') return;
      // A rewrite keeps the line (or lines, a squash's) it has: an amend, and each commit a rebase
      // replays, which git marks by its rebase folder beside the message. A cherry-pick makes
      // another commit, so it gets a line of its own.
      const rebasing = ['rebase-merge', 'rebase-apply'].some(dir => fs.existsSync(path.join(path.dirname(file), dir)));
      if ((source === 'commit' || rebasing) && /^Wisdom-Record:/m.test(fs.readFileSync(file, 'utf8'))) return;
      git(project, ['interpret-trailers', '--in-place', '--if-exists', 'addIfDifferent', '--trailer', `Wisdom-Record: r-${randomBytes(6).toString('hex')}`, file]);
    } else if (name === 'post-commit') {
      startJob(dataDir, gitText(project, ['rev-parse', 'HEAD']), 1, settingsNow(project, dataDir));
      retryJobs(dataDir);
      // Links still waiting from an earlier push get another try, in the background.
      const box = readOutbox(dataDir);
      if (box && !(box.pid && alive(box.pid))) queueLinks(dataDir, box.cause);
    } else if (name === 'post-rewrite') {
      // git ran an amend or a rebase: each new commit, and the commits it came from, exactly.
      const how = args[0] === 'amend' ? 'amend' : 'rebase';
      const writer = recorderId(dataDir);
      let count = 0;
      for (const [commit, from] of parseRewrites(input ?? readStdin())) if (writeLink(project, { commit, from, how, basis: 'git', writer }) !== 'kept') count++;
      if (count) jobLine(dataDir, `post-rewrite (${how}) · ${count} link${count === 1 ? '' : 's'} kept`);
    } else if (name === 'links') {
      // The outbox's background retry: a few tries, further apart each time.
      const box = readOutbox(dataDir);
      if (!box) return;
      fs.writeFileSync(outboxFile(dataDir), JSON.stringify({ ...box, pid: process.pid }));
      for (const wait of LINK_RETRY_MS) {
        sleep(wait);
        // A push in the meantime sent them and cleared the outbox: nothing left to do.
        if (!readOutbox(dataDir)) return;
        if ('sent' in await sendQueuedLinks(dataDir)) return;
      }
      const left = readOutbox(dataDir);
      if (left) fs.writeFileSync(outboxFile(dataDir), JSON.stringify({ ...left, pid: undefined }));
    } else if (name === 'record') {
      const sha = args[0];
      const started = Date.now();
      const job = readJob(dataDir, sha);
      writeJob(dataDir, { sha, at: job?.at ?? new Date().toISOString(), attempts: job?.attempts ?? 1, pid: process.pid, ...(job?.settings ? { settings: job.settings } : {}) });
      try { jobLine(dataDir, jobSummary(recordCommit(dataDir, sha, { settings: job?.settings }), started, job && job.attempts > 1 ? `job (attempt ${job.attempts})` : 'job')); }
      catch (error) { jobLine(dataDir, `${sha.slice(0, 12)} job failed after ${Math.round((Date.now() - started) / 1000)} s: ${error instanceof Error ? error.message : error}`); }
      finally { dropJob(dataDir, sha); }
    } else if (name === 'pre-push') {
      const [remote] = args;
      // Only the records of the commits being pushed go (policy 5.22), not all HEAD reaches.
      const tips = parsePushed(input ?? readStdin());
      // A commit whose job died gets its record and guide now; commits just made may still
      // have theirs being written (a guide that reads its sessions takes a minute or two).
      finishDeadJobs(dataDir, log);
      let running = jobs(dataDir).running;
      for (let waited = 0; running.length && waited < PUSH_WAIT_MS; waited += 250) {
        if (waited === 0) log(`Wisdom: waiting for ${running.length} commit guide${running.length === 1 ? '' : 's'} to be written…`);
        sleep(250);
        running = jobs(dataDir).running;
      }
      finishDeadJobs(dataDir, log);
      for (const sha of waitingForGuides(project, running.map(job => job.sha), pushHistory(project, tips))) recordCommit(dataDir, sha);
      const store = new ReadStore(dataDir);
      try {
        let result: PushResult;
        try { result = await push(store, dataDir, remote, tips); }
        catch (error) {
          // The push stopped part way (the remote could not be reached, or refused the sessions).
          // Links go first, so they may be there already; one quick try says, and any still
          // waiting go to the outbox, retried in the background.
          // A store that is not here took nothing; retrying cannot help until it is installed.
          if (!(error instanceof StoreMissing) && commitData(project).links.list('own').size) {
            try { await pushLinks(project, remote, tips); } catch (linkError) { queueLinks(dataDir, linkError instanceof Error ? linkError.message : String(linkError), tips); }
          }
          throw error;
        }
        log(`Wisdom: ${result.records} commit record${result.records === 1 ? '' : 's'}${result.links ? `, ${result.links} commit link${result.links === 1 ? '' : 's'}` : ''} and ${result.sessionsSent} session version(s) sent to ${result.remote}.`
          + (result.recordRedactions ? ` ${result.recordRedactions} possible secret${result.recordRedactions === 1 ? '' : 's'} redacted in the records first.` : '')
          + (result.missing.length ? ` Not on the remote, so reviewers cannot open them: ${result.missing.join(', ')}` : ''));
        for (const line of pushNotes(result)) log(`Wisdom: ${line}`);
        const held = result.sessions.filter(s => s.heldBack);
        if (held.length) log(`Wisdom: held back ${held.map(s => `${s.id.slice(0, 8)} (${s.heldBack})`).join(', ')}; it is tried again at each push.`);
        if (result.linksFailed) {
          log(`Wisdom: commit links not sent (${result.linksFailed}); retrying in the background. Your push is not affected.`);
          queueLinks(dataDir, result.linksFailed, tips);
        } else if (readOutbox(dataDir)) fs.rmSync(outboxFile(dataDir), { force: true });
      } finally { store.close(); }
    }
  } catch (error) {
    log(`Wisdom could not run its ${name} hook: ${String(error instanceof Error ? error.message : error).replace(/\.$/, '')}. Your ${name.startsWith('pre-push') ? 'push' : 'commit'} is not affected.`);
  }
}
