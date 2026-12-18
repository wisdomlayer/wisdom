/** Commit data kept in memory, for the proof (policy 11.6): the repositories (commit-data/) over a
 * store that is not git. Each version keeps its files and its parent, so history and descends work. */
import { createHash } from 'node:crypto';
import { commitDataOver, type CommitData } from '../src/commit-data/index.js';
import type { CommitDataStore, ItemChange, Kind, Scope, StoredObject, Version } from '../src/commit-data/store.js';

interface Kept { files: Record<string, Buffer>; parent?: Version; message: string }

export function memoryStore(): CommitDataStore {
  const versions = new Map<Version, Kept>();
  const items = new Map<string, Version>();
  const key = (kind: Kind, scope: Scope, id: string) => `${kind}|${scope}|${id}`;
  let made = 0;
  const store: CommitDataStore = {
    version: (kind, scope, id) => items.get(key(kind, scope, id)),
    list: (kind, scope) => new Map([...items].filter(([k]) => k.startsWith(`${kind}|${scope}|`)).map(([k, v]) => [k.split('|')[2], v] as [string, Version])
      .sort(([a], [b]) => a.localeCompare(b))),
    read: (kind, scope, id, name) => { const v = items.get(key(kind, scope, id)); return v ? versions.get(v)?.files[name] : undefined; },
    file: (version, name) => versions.get(version)?.files[name],
    files: asks => asks.map(([version, name]) => versions.get(version)?.files[name]),
    write: (files, message, parent) => {
      const kept = { files: Object.fromEntries(Object.entries(files).map(([n, b]) => [n, Buffer.from(b)])), parent, message };
      const version = createHash('sha256').update(JSON.stringify([made++, message, parent ?? null, Object.keys(files)])).digest('hex').slice(0, 40);
      versions.set(version, kept);
      return version;
    },
    set: (kind, scope, id, version, old) => store.apply([{ kind, scope, id, version, old }]),
    apply: (changes: ItemChange[]) => {
      for (const c of changes) if (c.old !== undefined && items.get(key(c.kind, c.scope, c.id)) !== c.old) throw new Error(`${c.kind} ${c.id} moved: not changed`);
      for (const c of changes) { if (c.version === undefined) items.delete(key(c.kind, c.scope, c.id)); else items.set(key(c.kind, c.scope, c.id), c.version); }
    },
    drop: (kind, scope, id) => { items.delete(key(kind, scope, id)); },
    history: (version, notIn) => {
      const stop = new Set(notIn ? store.history(notIn) : []);
      const out: Version[] = [];
      for (let at: Version | undefined = version; at && !stop.has(at); at = versions.get(at)?.parent) out.push(at);
      return out;
    },
    descends: (older, newer) => store.history(newer).includes(older),
    fingerprint: () => new Map(items),
    objects: (asked) => asked.flatMap(version => store.history(version)).map((name): StoredObject => ({ name, type: 'version',
      bytes: Buffer.from(JSON.stringify({ ...versions.get(name)!, files: Object.fromEntries(Object.entries(versions.get(name)!.files).map(([n, b]) => [n, b.toString('base64')])) })),
      parents: versions.get(name)!.parent ? [versions.get(name)!.parent!] : [] })),
    receive: objects => {
      for (const object of objects) {
        const kept = JSON.parse(object.bytes.toString('utf8'));
        versions.set(object.name, { ...kept, files: Object.fromEntries(Object.entries(kept.files as Record<string, string>).map(([n, b]) => [n, Buffer.from(b, 'base64')])) });
      }
    },
  };
  return store;
}

export const memoryData = (): CommitData => commitDataOver(memoryStore());
