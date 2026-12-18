import { catFiles, commitFiles, deleteRef, git, gitText, isAncestor, listRefs, readFile, resolve, setRef, setRefs } from '../team/gitrefs.js';
import type { CommitDataStore, ItemChange, Kind, Scope, StoredObject, Version } from './store.js';

/** Commit data kept as hidden refs in the developer's own clone, as Wisdom has always kept it.
 * Nothing here touches a branch, the index or the working tree: each version is a small commit
 * under `refs/wisdom/`, which git keeps (and pushes, in team mode) but never checks out.
 *
 *   records    own   refs/wisdom/records/<commit>
 *              team  refs/wisdom/fetched/records/<commit>   (what git pull and team fetch bring)
 *              final refs/wisdom/final/<commit>              (the record as its guide was first seen final)
 *   links      own   refs/wisdom/links/<commit>
 *              team  refs/wisdom/fetched/links/<commit>
 *   sessions   own   refs/wisdom/sessions/<recorder>/<id>
 *              team  refs/wisdom/fetched/sessions/<recorder>/<id>
 *   deletions  own   refs/wisdom/deleted                      (one item, ID '')
 *
 * Free of the database: git hooks import it.
 */
const PREFIX: Record<Kind, Partial<Record<Scope, string>>> = {
  records: { own: 'refs/wisdom/records/', team: 'refs/wisdom/fetched/records/', final: 'refs/wisdom/final/' },
  links: { own: 'refs/wisdom/links/', team: 'refs/wisdom/fetched/links/' },
  sessions: { own: 'refs/wisdom/sessions/', team: 'refs/wisdom/fetched/sessions/' },
  deletions: { own: 'refs/wisdom/deleted' },
};

/** The ref that keeps an item here. */
export function itemRef(kind: Kind, scope: Scope, id: string): string {
  const prefix = PREFIX[kind][scope];
  if (prefix === undefined) throw new Error(`Wisdom keeps no ${kind} in the ${scope} scope.`);
  return kind === 'deletions' ? prefix : prefix + id;
}

export function gitRefsStore(project: string): CommitDataStore {
  const list = (kind: Kind, scope: Scope): Map<string, Version> => {
    const prefix = PREFIX[kind][scope];
    if (prefix === undefined) return new Map();
    if (kind === 'deletions') { const version = resolve(project, prefix); return new Map(version ? [['', version]] : []); }
    return new Map([...listRefs(project, prefix)].map(([ref, sha]) => [ref.slice(prefix.length), sha]));
  };
  const change = ({ kind, scope, id, version, old }: ItemChange) => ({ ref: itemRef(kind, scope, id), sha: version, old });
  return {
    version: (kind, scope, id) => resolve(project, itemRef(kind, scope, id)),
    list,
    read: (kind, scope, id, name) => readFile(project, itemRef(kind, scope, id), name),
    file: (version, name) => readFile(project, version, name),
    files: asks => catFiles(project, asks.map(([version, name]) => `${version}:${name}`)),
    write: (files, message, parent) => commitFiles(project, files, message, parent),
    set: (kind, scope, id, version, old) => setRef(project, itemRef(kind, scope, id), version, old),
    apply: changes => setRefs(project, changes.map(change)),
    drop: (kind, scope, id) => deleteRef(project, itemRef(kind, scope, id)),
    history: (version, notIn) => gitText(project, ['rev-list', version, ...(notIn ? [`^${notIn}`] : [])]).split('\n').filter(Boolean),
    descends: (older, newer) => isAncestor(project, older, newer),
    fingerprint: () => listRefs(project, 'refs/wisdom/'),
    objects: (versions, have = []) => {
      if (!versions.length) return [];
      const names = gitText(project, ['rev-list', '--objects', '--stdin'], { input: [...versions, ...have.map(v => `^${v}`)].join('\n') + '\n' })
        .split('\n').filter(Boolean).map(line => line.split(' ')[0]);
      if (!names.length) return [];
      const out = git(project, ['cat-file', '--batch'], { input: names.join('\n') + '\n' });
      const found: StoredObject[] = [];
      for (let at = 0, k = 0; k < names.length; k++) {
        const end = out.indexOf(0x0a, at);
        const [name, type, size] = out.subarray(at, end).toString('utf8').split(' ');
        const bytes = Buffer.from(out.subarray(end + 1, end + 1 + Number(size)));
        at = end + 1 + Number(size) + 1;
        const parents = type === 'commit' ? [...bytes.toString('utf8').split('\n\n')[0].matchAll(/^parent ([0-9a-f]+)$/gm)].map(m => m[1]) : undefined;
        found.push({ name, type, bytes, ...(parents ? { parents } : {}) });
      }
      return found;
    },
    receive: objects => {
      for (const object of objects) {
        const name = gitText(project, ['hash-object', '-t', object.type, '-w', '--stdin'], { input: object.bytes });
        if (name !== object.name) throw new Error(`An object received as ${object.name} reads as ${name} here: not kept.`);
      }
    },
  };
}

/** Is this version's commit object here at all (a remote's version may not be fetched yet)? */
export function versionHere(project: string, version: Version): boolean {
  try { git(project, ['cat-file', '-e', `${version}^{commit}`]); return true; } catch { return false; }
}
