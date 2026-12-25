import fs from 'node:fs';
import { gitText, listRefs, recorderIn, resolve } from './gitrefs.js';
import { cameFrom, loadLinks, type CommitLink } from './links.js';
import { projectOf, type CommitRecord } from './commits.js';
import { describeKeys, policyOrThrow, sessionKey, teamIndex, type TeamSession } from './team.js';
import { commitData } from '../commit-data/index.js';
import { writeJson } from '../storage/ledger.js';
import { teamImportsFile } from '../core/paths.js';
import type { SharedLibrary } from '../share/shared.js';
import type { SessionStore } from '../storage/store.js';

/** `wisdom team clean <branch|commit>` (policy 5.42): take the teammates' sessions behind finished
 * work off this machine. Only the copies a team fetch brought, and only while the team's store
 * still has them. Nothing is remembered: a later fetch that needs one brings it back. Records,
 * links, the person's own recordings and their shares are never touched. */
export interface Cleaned {
  /** What goes (`preview`), or went. */
  sessions: TeamSession[];
  /** Copies that stay, and why, for a person to read. */
  kept: { key: string; why: string }[];
  /** Copies whose folder a program holds open: Wisdom finishes them later. */
  notRemoved: number;
}

const lines = (text: string) => text.split('\n').filter(Boolean);
const revList = (project: string, args: string[], revs: string[]) => lines(gitText(project, ['rev-list', ...args, '--stdin'], { input: revs.join('\n') + '\n' }));

/** The branch work is merged into, and its tips here: this clone's own and the remote's as last
 * fetched, since a pull request merged on the host is on the remote's first. */
function mainBranch(project: string, remote: string): { name: string; tips: string[] } {
  const heads = listRefs(project, 'refs/heads/'), tracked = listRefs(project, `refs/remotes/${remote}/`);
  let named = '';
  try { named = gitText(project, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).slice(`refs/remotes/${remote}/`.length); } catch { /* not known here */ }
  for (const name of [named, 'main', 'master']) {
    const tips = name ? [heads.get(`refs/heads/${name}`), tracked.get(`refs/remotes/${remote}/${name}`)].filter((sha): sha is string => !!sha) : [];
    if (tips.length) return { name, tips: [...new Set(tips)] };
  }
  throw new Error(`Cannot tell which branch work is merged into, so nothing was removed. Set it with: git remote set-head ${remote} --auto`);
}

/** A branch's own commits: those not on main; once a merge commit brought it to main, those that
 * merge brought. None when it was fast-forwarded: nothing says any more where it began. */
function branchCommits(project: string, tip: string, main: string[]): string[] {
  const own = revList(project, [], [tip, ...main.map(sha => `^${sha}`)]);
  if (own.length) return own;
  for (const head of main) {
    const after = new Set(revList(project, ['--ancestry-path'], [head, `^${tip}`]));
    const merge = revList(project, ['--first-parent'], [head, `^${tip}`]).filter(sha => after.has(sha)).at(-1);
    const brought = merge ? revList(project, [], [tip, `^${merge}^1`]) : [];
    if (brought.length) return brought;
  }
  return [];
}

/** The commits `name` stands for: a branch's own (this clone's, else the remote's), or one commit;
 * a merge commit on main stands for what it merged. */
function namedWork(project: string, name: string, remote: string, main: { name: string; tips: string[] }): { commits: string[]; branch?: string } {
  const local = listRefs(project, 'refs/heads/').get(`refs/heads/${name}`);
  const tracked = listRefs(project, 'refs/remotes/');
  const tip = local ?? tracked.get(`refs/remotes/${remote}/${name}`) ?? tracked.get(`refs/remotes/${name}`);
  if (tip) {
    if (name === main.name || name === `${remote}/${main.name}`) throw new Error(`${name} is the branch work is merged into. Name the finished branch, or one of its commits.`);
    const commits = branchCommits(project, tip, main.tips);
    if (!commits.length) throw new Error(`${name} has no commits of its own: none yet, or ${main.name} was fast-forwarded to it. Name one of its commits instead: wisdom team clean <commit>`);
    return { commits, ...(local ? { branch: name } : {}) };
  }
  const sha = name.startsWith('-') ? undefined : resolve(project, name);
  if (!sha) throw new Error(`No branch or commit here is called "${name}". Once a branch is deleted, name the commit that merged it.`);
  const merges = lines(gitText(project, ['rev-list', '--no-walk', '--merges', sha])).length > 0;
  // A merge of main into a branch would stand for main's work, so only one on main is opened up.
  const onMain = merges && !revList(project, ['--max-count=1'], [sha, ...main.tips.map(tip => `^${tip}`)]).length;
  return { commits: onMain ? revList(project, [], [sha, `^${sha}^1`]) : [sha] };
}

/** The team's sessions the records of these commits name, and of the commits they came from. */
function sessionsBehind(project: string, commits: Iterable<string>, links: Map<string, CommitLink>): Set<string> {
  const all = new Set(commits);
  for (const commit of [...all]) for (const from of cameFrom(commit, sha => links.get(sha))) all.add(from);
  const records = commitData(project).records, known = records.known();
  const versions = [...all].flatMap(commit => known.get(commit) ?? []);
  const keys = new Set<string>();
  for (const bytes of records.atMany(versions)) {
    let record: CommitRecord | undefined;
    try { record = bytes ? JSON.parse(bytes.toString('utf8')) as CommitRecord : undefined; } catch { /* unreadable: names nothing */ }
    for (const s of record?.sessions ?? []) if (s.recorder) keys.add(sessionKey(s.recorder, s.id));
  }
  return keys;
}

/** Which of `keys` unfinished work on another local branch still needs, and the branch. */
function stillNeeded(project: string, keys: Set<string>, work: { commits: string[]; branch?: string }, main: { name: string; tips: string[] }, links: Map<string, CommitLink>): Map<string, string> {
  const heads = [...listRefs(project, 'refs/heads/')].map(([ref, sha]) => [ref.slice('refs/heads/'.length), sha] as const)
    .filter(([name]) => name !== main.name && name !== work.branch);
  const head = resolve(project, 'HEAD');
  let detached = false;
  try { gitText(project, ['symbolic-ref', '--quiet', 'HEAD']); } catch { detached = true; }
  if (detached && head && !work.commits.includes(head)) heads.push(['the commit checked out', head]);
  // A squashed branch is finished though its own commits never reach main: main's links name them.
  const done = new Set(work.branch ? [] : work.commits.flatMap(commit => [commit, ...cameFrom(commit, sha => links.get(sha))]));
  if (links.size) for (const commit of revList(project, [], main.tips)) if (links.has(commit)) for (const from of cameFrom(commit, sha => links.get(sha))) done.add(from);
  const needed = new Map<string, string>();
  for (const [name, tip] of heads) {
    const commits = revList(project, [], [tip, ...main.tips.map(sha => `^${sha}`)]).filter(sha => !done.has(sha));
    if (!commits.length) continue;
    for (const key of sessionsBehind(project, commits, links)) if (keys.has(key) && !needed.has(key)) needed.set(key, name);
  }
  return needed;
}

type Imports = Record<string, { commit: string; shareId: string }>;
const readImports = (file: string): Imports => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Imports : {};

/** `preview`: list, remove nothing. `only`: remove no more than these (what a person was shown). */
export async function cleanTeam(captures: SessionStore, library: SharedLibrary, dataDir: string, name: string,
  options: { remote?: string; preview?: boolean; only?: string[] } = {}): Promise<Cleaned> {
  const project = projectOf(captures);
  const policy = policyOrThrow(project);
  const gitRemote = options.remote ?? policy.remote ?? 'origin';
  const main = mainBranch(project, gitRemote);
  const work = namedWork(project, name, gitRemote, main);
  const links = loadLinks(project);
  const me = recorderIn(dataDir);
  const sessions = commitData(project).sessions;
  const file = teamImportsFile(dataDir);
  const here = new Set([...sessions.list('team').keys(), ...Object.keys(readImports(file))]);
  const keys = new Set([...sessionsBehind(project, work.commits, links)]
    .filter(key => here.has(key) && !(me && key.startsWith(`${me}/`)) && (!options.only || options.only.includes(key))));
  if (!keys.size) return { sessions: [], kept: [], notRemoved: 0 };

  const kept: Cleaned['kept'] = [];
  for (const [key, branch] of stillNeeded(project, keys, work, main, links)) {
    kept.push({ key, why: `${branch} still needs it` });
    keys.delete(key);
  }
  if (keys.size) {
    // The last copy is never removed: with no answer from the team's store, all of them stay.
    let index;
    try { index = (await teamIndex(project, policy, options.remote)).index; }
    catch (error) { throw new Error(`Nothing was removed: only the team's store can say it still has these sessions. ${error instanceof Error ? error.message : error}`); }
    for (const key of [...keys]) if (!index.has({ kind: 'session', id: key })) {
      kept.push({ key, why: 'the team\'s store does not have it, so this may be the last copy' });
      keys.delete(key);
    }
  }
  const found = describeKeys(project, dataDir, [...keys]);
  if (options.preview) return { sessions: found, kept, notRemoved: 0 };

  // No waiting from here on, so a fetch never runs in between.
  const imports = readImports(file);
  let notRemoved = 0;
  for (const key of keys) {
    sessions.drop('team', key);
    if (!imports[key]) continue;
    if (!library.remove(imports[key].shareId)) notRemoved++;
    delete imports[key];
    writeJson(file, imports);
  }
  return { sessions: found, kept, notRemoved };
}
