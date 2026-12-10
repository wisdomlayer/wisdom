import { gitRefsStore } from './git-refs.js';
import type { CommitDataStore, ItemChange, Scope, Version } from './store.js';

export type { CommitDataStore, ItemChange, Kind, Scope, Version } from './store.js';

/** Wisdom's commit data, by kind (design policy 11.6): the only way code reads or changes commit
 * records, commit links, pushed sessions and the deletion list. Built once over any store, so a
 * new place to keep them is a new store, never a change here or in the code that reads them.
 *
 * Plain access only. What a record or link means, which copy wins and how links join stay with
 * the code that reads them (links.ts, team.ts, commits.ts).
 */
export interface CommitData {
  records: Records;
  links: Links;
  sessions: Sessions;
  deletions: Deletions;
  /** What changes when any of it changes. */
  fingerprint(): Map<string, Version>;
  /** The store underneath, for what the kinds do not cover. */
  store: CommitDataStore;
}

/** One record per commit: record.json. */
export interface Records {
  version(scope: Scope, commit: string): Version | undefined;
  /** Commits with a record in a scope, with its version. */
  list(scope: Scope): Map<string, Version>;
  /** record.json of a version. */
  at(version: Version): Buffer | undefined;
  /** record.json of many versions, in the order asked. */
  atMany(versions: Version[]): (Buffer | undefined)[];
  /** A scope's record of a commit. */
  read(scope: Scope, commit: string): Buffer | undefined;
  /** This clone's own record of a commit, else the team's copy, as text. */
  text(commit: string): string | undefined;
  /** Every commit with a record here, own or the team's, with the version read for it (own first). */
  known(): Map<string, Version>;
  /** Records here (own or the team's) whose Wisdom-Record ID is one of these, in that order. */
  withIds(ids: string[]): { commit: string; text: string }[];
  /** A new version of record.json, on top of `parent`. Moves no pointer. */
  write(text: string, message: string, parent?: Version): Version;
  /** Keep this text as this clone's own record of a commit, on top of `parent` when given. */
  put(commit: string, text: string, message: string, parent?: Version): Version;
  set(scope: Scope, commit: string, version: Version, old?: Version): void;
  /** Many pointers, all or none. */
  apply(changes: { scope: Scope; commit: string; version?: Version; old?: Version }[]): void;
  /** The versions from `version` back, leaving out `notIn` and what it builds on. */
  history(version: Version, notIn?: Version): Version[];
  descends(older: Version, newer: Version): boolean;
}

/** One link per rewritten commit: link.json. */
export interface Links {
  version(scope: 'own' | 'team', commit: string): Version | undefined;
  list(scope: 'own' | 'team'): Map<string, Version>;
  read(scope: 'own' | 'team', commit: string): Buffer | undefined;
  /** link.json of every link in a scope, by commit. */
  readAll(scope: 'own' | 'team'): Map<string, Buffer | undefined>;
  /** Keep this text as this clone's own link of a commit, on top of the one there. */
  put(commit: string, text: string, message: string): Version;
}

/** Pushed session versions, by key (recorder/id): session.wisdom-share and meta.json. */
export interface Sessions {
  version(scope: 'own' | 'team', key: string): Version | undefined;
  list(scope: 'own' | 'team'): Map<string, Version>;
  file(version: Version, name: 'session.wisdom-share' | 'meta.json'): Buffer | undefined;
  write(files: { 'session.wisdom-share': Buffer; 'meta.json': string }, message: string, parent?: Version): Version;
  set(scope: 'own' | 'team', key: string, version: Version): void;
  drop(scope: 'own' | 'team', key: string): void;
}

/** The team's deletion list: deleted.json. */
export interface Deletions {
  version(): Version | undefined;
  /** deleted.json as last kept here. */
  read(): Buffer | undefined;
  write(text: string, message: string, parent?: Version): Version;
  set(version: Version): void;
}

export function commitDataOver(store: CommitDataStore): CommitData {
  const records: Records = {
    version: (scope, commit) => store.version('records', scope, commit),
    list: scope => store.list('records', scope),
    at: version => store.file(version, 'record.json'),
    atMany: versions => store.files(versions.map(version => [version, 'record.json'])),
    read: (scope, commit) => store.read('records', scope, commit, 'record.json'),
    text: commit => (store.read('records', 'own', commit, 'record.json') ?? store.read('records', 'team', commit, 'record.json'))?.toString('utf8'),
    known: () => {
      const found = new Map(store.list('records', 'own'));
      for (const [commit, version] of store.list('records', 'team')) if (!found.has(commit)) found.set(commit, version);
      return found;
    },
    withIds: ids => {
      if (!ids.length) return [];
      const found: { commit: string; text: string }[] = [];
      const idOf = (text: string) => /"recordId":\s*"([^"]+)"/.exec(text)?.[1];
      for (const [commit, version] of records.known()) {
        const bytes = store.file(version, 'record.json');
        if (!bytes) continue;
        const text = bytes.toString('utf8');
        const id = idOf(text);
        if (id && ids.includes(id)) found.push({ commit, text });
      }
      return found.sort((a, b) => ids.indexOf(idOf(a.text)!) - ids.indexOf(idOf(b.text)!));
    },
    write: (text, message, parent) => store.write({ 'record.json': text }, message, parent),
    put: (commit, text, message, parent) => {
      const version = store.write({ 'record.json': text }, message, parent);
      store.set('records', 'own', commit, version);
      return version;
    },
    set: (scope, commit, version, old) => store.set('records', scope, commit, version, old),
    apply: changes => store.apply(changes.map(({ scope, commit, version, old }): ItemChange => ({ kind: 'records', scope, id: commit, version, old }))),
    history: (version, notIn) => store.history(version, notIn),
    descends: (older, newer) => store.descends(older, newer),
  };
  const links: Links = {
    version: (scope, commit) => store.version('links', scope, commit),
    list: scope => store.list('links', scope),
    read: (scope, commit) => store.read('links', scope, commit, 'link.json'),
    readAll: scope => {
      const listed = [...store.list('links', scope)];
      const bytes = store.files(listed.map(([, version]) => [version, 'link.json']));
      return new Map(listed.map(([commit], k) => [commit, bytes[k]]));
    },
    put: (commit, text, message) => {
      const version = store.write({ 'link.json': text }, message, store.version('links', 'own', commit));
      store.set('links', 'own', commit, version);
      return version;
    },
  };
  const sessions: Sessions = {
    version: (scope, key) => store.version('sessions', scope, key),
    list: scope => store.list('sessions', scope),
    file: (version, name) => store.file(version, name),
    write: (files, message, parent) => store.write(files, message, parent),
    set: (scope, key, version) => store.set('sessions', scope, key, version),
    drop: (scope, key) => store.drop('sessions', scope, key),
  };
  const deletions: Deletions = {
    version: () => store.version('deletions', 'own', ''),
    read: () => store.read('deletions', 'own', '', 'deleted.json'),
    write: (text, message, parent) => store.write({ 'deleted.json': text }, message, parent),
    set: version => store.set('deletions', 'own', '', version),
  };
  return { records, links, sessions, deletions, fingerprint: () => store.fingerprint(), store };
}

/** This project's commit data. Git refs in its own clone, the only store there is today. */
export function commitData(project: string): CommitData {
  return commitDataOver(gitRefsStore(project));
}
