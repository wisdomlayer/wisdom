/** The contract every place that keeps Wisdom's commit data implements (design policy 11.6):
 * today git refs in the developer's own clone (git-refs.ts); later a bucket or the Wisdom server.
 *
 * What it keeps: four kinds of item, each in a scope, each pointing at a version that never
 * changes once written and holds a few named files:
 *
 *   records    one per commit (record.json)          own · team (as last fetched) · final (first seen final)
 *   links      one per rewritten commit (link.json)  own · team
 *   sessions   pushed session versions, by key      own · team
 *              recorder/id (session.wisdom-share, meta.json)
 *   deletions  the team's deletion list (deleted.json), one item with the ID ''   own
 *
 * The store holds no rules: which copy wins, how links join, what a record means, all stay with
 * the code that reads it. It only keeps items and their versions, and moves a pointer only as
 * asked: `old` given, only if the item is still there.
 */
export type Kind = 'records' | 'links' | 'sessions' | 'deletions';
export type Scope = 'own' | 'team' | 'final';
/** A version's name: opaque to readers (a git commit's sha in the git-refs store). */
export type Version = string;

/** One object a version is made of, by the name the store gives it, which is the same in every
 * place that keeps it: received here, it makes the same version. `parents`: for a version
 * itself, the versions it builds on (so a store that is not this one can tell what descends). */
export interface StoredObject { name: string; type: string; bytes: Buffer; parents?: string[] }

/** One pointer to move, all or none with the others (`version` absent: take the item away). */
export interface ItemChange { kind: Kind; scope: Scope; id: string; version?: Version; old?: Version }

export interface CommitDataStore {
  /** The version an item points at now. */
  version(kind: Kind, scope: Scope, id: string): Version | undefined;
  /** Every item of a kind in a scope, by ID, with its version, in ID order. */
  list(kind: Kind, scope: Scope): Map<string, Version>;
  /** A file of the version an item points at now (one read, not two). */
  read(kind: Kind, scope: Scope, id: string, name: string): Buffer | undefined;
  /** A file of a version. */
  file(version: Version, name: string): Buffer | undefined;
  /** Files of many versions at once, in the order asked: undefined for one that is not there. */
  files(asks: [version: Version, name: string][]): (Buffer | undefined)[];
  /** A new version holding these files, on top of `parent` when given. Moves no pointer. */
  write(files: Record<string, string | Buffer>, message: string, parent?: Version): Version;
  /** Point an item at a version; with `old`, only if it still points there. */
  set(kind: Kind, scope: Scope, id: string, version: Version, old?: Version): void;
  /** Many pointers, all or none, each only if it is still where `old` says (absent: not there). */
  apply(changes: ItemChange[]): void;
  /** Take an item away; nothing happens when it is not there. */
  drop(kind: Kind, scope: Scope, id: string): void;
  /** The versions from `version` back, newest first, leaving out `notIn` and what it builds on. */
  history(version: Version, notIn?: Version): Version[];
  /** Is `newer` built on `older` (or the same)? */
  descends(older: Version, newer: Version): boolean;
  /** Every item of every kind and scope with its version, under a name of the store's own: what
   * changes when anything kept changes (a build's inputs). */
  fingerprint(): Map<string, Version>;
  /** Every object these versions are made of, their history included, leaving out what `have`
   * (versions here) already holds: what a team store that is not this kind carries between clones. */
  objects(versions: Version[], have?: Version[]): StoredObject[];
  /** Keep these objects here, under the same names. */
  receive(objects: StoredObject[]): void;
}
