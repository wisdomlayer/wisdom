import { recordIds } from './gitrefs.js';
import { commitData } from '../commit-data/index.js';
import { explainsAll, type CommitRecord } from './commits.js';

/** A commit's record as text: this clone's own, else a copy `git pull` brought. */
export function recordText(cwd: string, commit: string): string | undefined {
  return commitData(cwd).records.text(commit);
}

/** Commit links: how a commit that git or GitHub rewrote finds the records of the commits it
 * came from. An amend, a rebase, a squash or rebase merge on GitHub, a history cleanup: each
 * gives the work a new sha, and records are kept by sha. A link says "this commit came from
 * those", and comes only from something that saw the rewrite or can prove it:
 *
 *   git          git's own post-rewrite hook, which hands over the exact old and new shas
 *   github       GitHub's API: the pull request that made this commit, and its commits
 *   commit-map   git filter-repo's own old-to-new list
 *   patch-id     the same change (`git patch-id`), on a commit nobody linked
 *   order        a commit of a rebase merge whose change differs, between two that matched
 *
 * Never from a commit message or anything a person types, and never from a model. A link is
 * a new object beside the records: records, sessions and messages are never changed. One ref
 * per new commit, `refs/wisdom/links/<sha>` (link.json), so a lookup is one read and two
 * writers never conflict. A stronger link replaces a weaker one as a new version on top of it,
 * so its history stays.
 */

export type LinkHow = 'amend' | 'rebase' | 'squash-merge' | 'rebase-merge' | 'filter-repo' | 'rewrite';
export type LinkBasis = 'git' | 'github' | 'commit-map' | 'patch-id' | 'order';

export interface CommitLink {
  kind: 'wisdom-commit-link'; version: 1;
  /** The new commit, and the commits it came from (several for a squash or a fixup). */
  commit: string; from: string[];
  how: LinkHow; basis: LinkBasis;
  /** The pull request, when GitHub made the commit. */
  pr?: number;
  writtenAt: string;
  /** Who wrote it: a recorder ID (a person's data folder), or the CI job. */
  writer: string;
}

const STRENGTH: Record<LinkBasis, number> = { git: 3, github: 3, 'commit-map': 3, 'patch-id': 2, order: 1 };
/** Links that rest on a record of what happened, not on comparing content. */
export const exact = (basis: LinkBasis) => STRENGTH[basis] === 3;

export const linkRef = (commit: string) => `refs/wisdom/links/${commit}`;

/** A value that is a link this version reads. */
export const isLink = (link: any): link is CommitLink => link?.kind === 'wisdom-commit-link' && Array.isArray(link.from) && !!STRENGTH[link.basis as LinkBasis];

function parse(bytes: Buffer | undefined): CommitLink | undefined {
  if (!bytes) return undefined;
  try {
    const link = JSON.parse(bytes.toString('utf8'));
    return isLink(link) ? link : undefined;
  } catch { return undefined; }
}

/** This clone's own link for a commit. */
export function ownLink(cwd: string, commit: string): CommitLink | undefined {
  return parse(commitData(cwd).links.read('own', commit));
}

/** The link for a commit: this clone's own, or a copy a pull or fetch brought, the stronger
 * of the two (this clone's own when they are as strong). */
export function readLink(cwd: string, commit: string): CommitLink | undefined {
  const own = ownLink(cwd, commit);
  const fetched = parse(commitData(cwd).links.read('team', commit));
  if (!own || !fetched) return own ?? fetched;
  return STRENGTH[fetched.basis] > STRENGTH[own.basis] ? fetched : own;
}

/** Every link here, by commit, read in one git process: the same choice as `readLink` makes
 * for each (the stronger of this clone's own and a fetched copy, its own when as strong). */
export function loadLinks(cwd: string): Map<string, CommitLink> {
  const data = commitData(cwd);
  const read = (scope: 'own' | 'team') => new Map([...data.links.readAll(scope)].flatMap(([commit, bytes]) => {
    const link = parse(bytes); return link ? [[commit, link] as const] : [];
  }));
  const links = read('own');
  for (const [commit, fetched] of read('team')) {
    const own = links.get(commit);
    if (!own || STRENGTH[fetched.basis] > STRENGTH[own.basis]) links.set(commit, fetched);
  }
  return links;
}

export type LinkWrite = 'written' | 'kept' | 'joined' | 'replaced';

/** Keep a link here, unless an as-strong one is already kept. Two links from git for the same
 * commit are joined (a fixup gives git's hook its pairs in two goes: once while amending, once
 * at the end of the rebase). A stronger link replaces a weaker one, on top of it. */
export function writeLink(cwd: string, given: Omit<CommitLink, 'kind' | 'version' | 'writtenAt'> & { writtenAt?: string }): LinkWrite {
  const from = [...new Set(given.from)].filter(sha => sha !== given.commit);
  if (!from.length) return 'kept';
  const before = ownLink(cwd, given.commit);
  let link: CommitLink = { kind: 'wisdom-commit-link', version: 1, ...given, from, writtenAt: given.writtenAt ?? new Date().toISOString() };
  let outcome: LinkWrite = 'written';
  if (before) {
    if (before.basis === 'git' && link.basis === 'git') {
      const joined = [...new Set([...before.from, ...from])];
      if (joined.length === before.from.length) return 'kept';
      link = { ...link, from: joined, how: before.how === 'rebase' || link.how === 'rebase' ? 'rebase' : link.how };
      outcome = 'joined';
    } else if (STRENGTH[link.basis] > STRENGTH[before.basis]) outcome = 'replaced';
    else return 'kept';
  }
  commitData(cwd).links.put(given.commit, JSON.stringify(link, null, 2) + '\n', `wisdom link for ${given.commit}`);
  return outcome;
}

/** A record a commit leads to through its links, or the commit where the way stops. */
export interface Linked {
  /** The commit whose record this is (or would be). */
  commit: string;
  /** Its record, when it is here. Absent: neither a record nor a link of it is here. */
  record?: CommitRecord;
  /** The links followed to get here, the new commit's first. */
  via: CommitLink[];
}

/** Follow a commit's links down to records. Undefined when the commit has no link. A commit
 * that was itself rewritten earlier (amended, then squashed) has a link of its own, followed
 * the same way. A record that leaves something unexplained does not end the way: a partial one
 * is kept and its commit's link followed too; one with no steps gives way to records with steps
 * its link leads to, and stands when there are none. Each commit is visited once, so a loop of
 * links ends. */
export function followLinks(cwd: string, commit: string, depth = 20): Linked[] | undefined {
  const records = commitData(cwd).records;
  return followWith(commit, sha => {
    const text = records.text(sha);
    try { return text ? JSON.parse(text) as CommitRecord : undefined; } catch { return undefined; }
  }, sha => readLink(cwd, sha), depth);
}

/** followLinks, with records and links read by the caller (the Commits builder has them all). */
export function followWith(commit: string, recordOf: (sha: string) => CommitRecord | undefined,
  linkOf: (sha: string) => CommitLink | undefined, depth = 20): Linked[] | undefined {
  const top = linkOf(commit);
  if (!top) return undefined;
  const seen = new Set([commit]);
  const walk = (link: CommitLink, via: CommitLink[], left: number): Linked[] => {
    const found: Linked[] = [];
    const path = [...via, link];
    for (const from of link.from) {
      if (seen.has(from)) continue;
      seen.add(from);
      const record = recordOf(from);
      const next = left > 0 && !(record && explainsAll(record)) ? linkOf(from) : undefined;
      const earlier = next ? walk(next, path, left - 1) : [];
      if (!record) { found.push(...(next ? earlier : [{ commit: from, via: path }])); continue; }
      const work = earlier.some(item => item.record?.steps.length);
      if (record.steps.length || !work) found.push({ commit: from, record, via: path });
      // With no work among them, the earlier records add nothing to this one; one that is not
      // here might, so it is still named.
      found.push(...(work ? earlier : earlier.filter(item => !item.record)));
    }
    return found;
  };
  return walk(top, [], depth);
}

/** What a commit's links add to its own record: the commits they lead to, less those whose every
 * step the own record already has (an amend by the person who recorded the work). None when no
 * record among them has a step of its own to add. */
export function addedTo(own: CommitRecord, linked: Linked[]): Linked[] {
  const key = (step: CommitRecord['steps'][number]) => JSON.stringify([step.session, step.position, step.before, step.after]);
  const has = new Set(own.steps.map(key));
  const covered = (item: Linked) => !!item.record?.steps.length && item.record.steps.every(step => has.has(key(step)));
  const left = linked.filter(item => !covered(item));
  return left.some(item => item.record?.steps.length) ? left : [];
}

/** Every commit a commit's links name, however many links deep, whatever records they have. */
export function cameFrom(commit: string, linkOf: (sha: string) => CommitLink | undefined): Set<string> {
  const found = new Set<string>();
  const todo = [commit];
  for (let sha = todo.pop(); sha; sha = todo.pop()) {
    for (const from of linkOf(sha)?.from ?? []) if (from !== commit && !found.has(from)) { found.add(from); todo.push(from); }
  }
  return found;
}

/** Records found by one Wisdom-Record ID can be a commit's and, after a rebase kept its line, the
 * rewritten commit's. The older one is left out when the newer one stands for it: it explains its
 * whole commit, or has every step of the older one. */
export function withoutRewritten(records: CommitRecord[], linkOf: (sha: string) => CommitLink | undefined): CommitRecord[] {
  if (records.length < 2) return records;
  const origins = new Map(records.map(record => [record, cameFrom(record.commit.sha, linkOf)]));
  return records.filter(older => !records.some(newer => newer !== older && origins.get(newer)!.has(older.commit.sha)
    && !origins.get(older)!.has(newer.commit.sha)
    && (explainsAll(newer) || !addedTo(newer, [{ commit: older.commit.sha, record: older, via: [] }]).length)));
}

/** The records a commit's message names through its Wisdom-Record lines, besides its own, and
 * besides those of commits its links already say it came from. */
export function carriedRecords(cwd: string, commit: string, own: CommitRecord | undefined): CommitRecord[] {
  const ids = recordIds(cwd, commit).filter(id => id !== own?.recordId);
  if (!ids.length) return [];
  const linkOf = (sha: string) => readLink(cwd, sha);
  const origins = cameFrom(commit, linkOf);
  const records = commitData(cwd).records.withIds(ids).filter(found => found.commit !== commit && !origins.has(found.commit))
    .map(found => JSON.parse(found.text) as CommitRecord);
  return withoutRewritten(records, linkOf);
}

/** How a link came about, in plain words. */
export function linkWords(link: CommitLink): string {
  const pr = link.pr ? ` of PR #${link.pr}` : '';
  const how = { amend: 'amended', rebase: 'rebased', 'squash-merge': `squash merge${pr}`, 'rebase-merge': `rebase merge${pr}`,
    'filter-repo': 'history rewritten by git filter-repo', rewrite: 'rewritten' }[link.how];
  const basis = { git: 'git reported the rewrite', github: 'from GitHub\'s pull request', 'commit-map': 'from git filter-repo\'s commit map',
    'patch-id': 'paired by patch-id: the same change', order: 'paired by position only, since its change differs: a weaker link' }[link.basis];
  return `${how}, ${basis}`;
}

/** What git's post-rewrite hook reads on stdin, one `<old> <new> [extra]` per line, as each new
 * commit with the commits it came from (a fixup or squash gives several). */
export function parseRewrites(input: string): Map<string, string[]> {
  const pairs = new Map<string, string[]>();
  for (const line of input.split(/\r?\n/)) {
    const [old, next] = line.trim().split(/\s+/);
    if (!/^[0-9a-f]{40,64}$/.test(old ?? '') || !/^[0-9a-f]{40,64}$/.test(next ?? '') || old === next) continue;
    const list = pairs.get(next) ?? pairs.set(next, []).get(next)!;
    if (!list.includes(old)) list.push(old);
  }
  return pairs;
}

/** git filter-repo's `.git/filter-repo/commit-map`: a header line, then `<old> <new>` per commit.
 * A commit filter-repo dropped maps to all zeros and is left out. */
export function parseCommitMap(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const [old, next] = line.trim().split(/\s+/);
    if (!/^[0-9a-f]{40,64}$/.test(old ?? '') || !/^[0-9a-f]{40,64}$/.test(next ?? '') || /^0+$/.test(next) || old === next) continue;
    out.push([old, next]);
  }
  return out;
}

export interface Pairing { main: string; pr?: string; basis?: 'patch-id' | 'order' }

/** Pair the commits a rebase merge put on main with the pull request's commits, both oldest
 * first. First by patch-id (the same change); then each commit left over that sits between two
 * pairs (or the ends) with exactly as many left over on the pull request's side between the same
 * two pairs, in the same order. Anything else stays unpaired: a guess is never written. */
export function pairCommits(main: { sha: string; patchId?: string }[], pr: { sha: string; patchId?: string }[]): Pairing[] {
  const to = new Array<number>(main.length).fill(-1);
  const used = new Set<number>();
  main.forEach((commit, i) => {
    if (!commit.patchId) return;
    const j = pr.findIndex((other, k) => !used.has(k) && other.patchId === commit.patchId);
    if (j >= 0) { to[i] = j; used.add(j); }
  });
  const basis: Pairing['basis'][] = to.map(j => j >= 0 ? 'patch-id' : undefined);
  const anchors = [[-1, -1], ...to.flatMap((j, i) => j >= 0 ? [[i, j]] : []), [main.length, pr.length]];
  for (let k = 1; k < anchors.length; k++) {
    const [a, x] = anchors[k - 1], [b, y] = anchors[k];
    if (y <= x || b - a !== y - x) continue;
    for (let i = a + 1; i < b; i++) { const j = x + (i - a); if (!used.has(j)) { to[i] = j; used.add(j); basis[i] = 'order'; } }
  }
  return main.map((commit, i) => to[i] >= 0 ? { main: commit.sha, pr: pr[to[i]].sha, basis: basis[i] } : { main: commit.sha });
}
