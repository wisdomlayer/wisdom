/** A commit's reply from records and links another program hands over, with no git repository and no
 * `.wisdom/` folder (library.ts). It is the reply of `wisdom glance --commit`, written by the same
 * code (`commitReply`); what git would have answered is said to be unknown, never guessed. */
import { commitReply } from './discovery.js';
import { explainsAll, type CommitRecord } from '../team/commits.js';
import { followWith, isLink, type CommitLink } from '../team/links.js';
import type { SessionStore } from '../storage/store.js';

export interface Given {
  /** What is held for a commit: the JSON of its record, of its link. */
  record(sha: string): unknown;
  link?(sha: string): unknown;
  /** A session a record cites, and the name that opens it. */
  session?(id: string, recorder?: string): Promise<{ store: SessionStore; name: string } | undefined>;
}

/** As deep as links are followed in a project. */
const DEPTH = 20;

function json(value: unknown, what: string): any {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' && !(value instanceof Uint8Array)) return value;
  try { return JSON.parse(typeof value === 'string' ? value : Buffer.from(value).toString('utf8')); }
  catch { throw new Error(`${what} is not JSON.`); }
}

export async function givenCommit(sha: string, given: Given, from?: number): Promise<string> {
  const records = new Map<string, CommitRecord>(), links = new Map<string, CommitLink>();
  const takeRecord = async (commit: string): Promise<CommitRecord | undefined> => {
    const what = `The record given for commit ${commit.slice(0, 12)}`, record = json(await given.record(commit), what);
    if (record === undefined) return undefined;
    if (record.kind !== 'wisdom-commit-record' || record.version !== 1 || typeof record.commit?.sha !== 'string'
      || ![record.steps, record.files, record.sessions].every(Array.isArray)) throw new Error(`${what} is not a commit record this version reads.`);
    records.set(commit, record);
    return record;
  };
  const takeLink = async (commit: string): Promise<CommitLink | undefined> => {
    const what = `The link given for commit ${commit.slice(0, 12)}`, link = json(await given.link?.(commit), what);
    if (link === undefined) return undefined;
    if (!isLink(link) || link.commit !== commit) throw new Error(`${what} is not a link of that commit this version reads.`);
    links.set(commit, link);
    return link;
  };

  const [record, link] = await Promise.all([takeRecord(sha), takeLink(sha)]);
  if (record && record.commit.sha !== sha) throw new Error(`The record given for commit ${sha.slice(0, 12)} is of another commit, ${record.commit.sha.slice(0, 12)}.`);
  const whole = !!record && explainsAll(record);
  // Asked for a level at a time, and only where the way goes on (followWith's own rule).
  const seen = new Set([sha]);
  let level = !link || whole && link.from.length !== 1 ? [] : link.from;
  for (let depth = 0; level.length && depth <= DEPTH; depth++) {
    const now = [...new Set(level)].filter(commit => !seen.has(commit));
    now.forEach(commit => seen.add(commit));
    const next = await Promise.all(now.map(async commit => {
      const found = await takeRecord(commit);
      return whole || depth === DEPTH || found && explainsAll(found) ? [] : (await takeLink(commit))?.from ?? [];
    }));
    level = next.flat();
  }
  const linked = whole ? undefined : followWith(sha, commit => records.get(commit), commit => links.get(commit), DEPTH);

  // The sessions the shown records cite, each by the recorder its record gives it.
  const key = (id: string, recorder?: string) => `${recorder ?? ''}/${id}`;
  const sessions = new Map<string, { store: SessionStore; name: string } | undefined>();
  if (given.session) for (const shown of [record, ...(linked ?? []).map(item => item.record)]) {
    for (const cited of shown?.sessions ?? []) {
      const recorder = cited.recorder ?? shown!.recorder;
      if (!sessions.has(key(cited.id, recorder))) sessions.set(key(cited.id, recorder), await given.session(cited.id, recorder));
    }
  }

  return commitReply({
    sha, subject: record?.commit.subject, record, link, linked, carried: [], local: false,
    lookup: (id, recorder) => sessions.get(key(id, recorder))?.store,
    reader: { given: (id, recorder) => { const name = sessions.get(key(id, recorder))?.name; return name === id ? undefined : name; } },
    changeNote: rewritten => {
      // Several commits into one, or paired by position: a project says nothing here either. By
      // patch-id: it was paired because the change is the same.
      if (rewritten.from.length !== 1 || rewritten.basis === 'order' || rewritten.basis === 'patch-id') return '';
      const now = record?.patchId, before = records.get(rewritten.from[0])?.patchId;
      if (!now || !before) return '; whether the change was edited in the rewrite is not known here';
      return now === before ? '' : '; its change differs from the commit it came from (edited in the rewrite)';
    },
    otherwise: () => [`commit ${sha.slice(0, 12)}`, 'no record of this commit was given, so what made it is not known here', `the commit's own diff: git show ${sha.slice(0, 12)}`],
    words: { another: commit => `commit ${commit.slice(0, 12)}`, notHere: 'no record of this commit was given: not pushed, or made without Wisdom',
      end: 'read from the record and links given, without the git repository: recorded commits named only in its message are not looked for' },
  }, undefined, from);
}
