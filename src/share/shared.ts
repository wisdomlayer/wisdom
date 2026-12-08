import fs from 'node:fs';
import path from 'node:path';
import type { Captures } from '../record/captures.js';
import { LedgerDatabase } from '../storage/database.js';
import { ledger, prepareSearch } from '../read/discovery.js';
import { Ledger, hash, writeJson } from '../storage/ledger.js';
import type { ViewRequest } from '../core/schema.js';
import { readShare, type ShareFile } from './share.js';
import { stats } from '../read/stats.js';
import type { CopyNote, SessionStore, SharedInfo, SharedSession } from '../storage/store.js';
import { view } from '../read/views.js';
import { nameOne, type Named } from '../read/names.js';

// A shared file names its own sessions and files. Anything outside these shapes could write
// outside the store's folder, so it is refused.
const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A copy's folder is named by the first 16 hex characters of its share file's hash. */
const SHARE_ID = /^[a-f0-9]{16}$/;
const safeFile =/^(?:payloads\/[a-f0-9]{64}|native-session\.jsonl|subagents\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl)$/;

interface StoreInfo { shareId: string; sourceName: string; importedAt: string; header: ShareFile['header'] }

/** `copies.json`: each session's copies here, numbered `~1`, `~2`… in the order they came. A copy
 * is known by a hash of its record IDs (records are only ever added, never changed), so two
 * exports of an unchanged session are one copy. `last` is the highest number ever given: a
 * number is never moved or reused, even after a copy is removed (policy 5.39). */
interface Copies { [captureId: string]: { last: number; copies: { [shareId: string]: { n: number; hash: string } } } }

/** What an import did with each session in the file. `copy` is the number of the copy that
 * holds it here: the new one, or the one that already held all its records. */
export interface ImportedSession {
  captureId: string;
  harness: string;
  state: 'new' | 'here' | 'older' | 'yours';
  copy?: number;
  /** A new copy's turns. */
  turns?: number;
}

/** What a hand import did, and who the file is from. */
export interface Imported { store?: SharedStore; added: boolean; sessions: ImportedSession[]; header: ShareFile['header'] }

/** A session's turns in a store: its prompts, subagents' left out. */
export const turnsIn = (store: SessionStore, id: string) => Number(store.database.sql.prepare(
  `SELECT count(*) AS n FROM records WHERE capture_id=? AND type='input' AND json_extract(body,'$.agentId') IS NULL`).get(id)!.n);

/** A session's records, as one hash: the copy's identity. */
const recordsHash = (ids: Iterable<string>) => hash([...ids].sort().join('\n'));

/** One imported share file: its own database, built from the file's records, and its
 * sessions' evidence folders. Read-only: nothing records into it, and its versions are its own.
 */
export class SharedStore implements SessionStore {
  readonly database: LedgerDatabase;
  readonly shared: SharedInfo;
  private ledgers = new Map<string, Ledger>();

  constructor(readonly dataDir: string) {
    const info: StoreInfo = JSON.parse(fs.readFileSync(path.join(dataDir, 'info.json'), 'utf8'));
    this.database = new LedgerDatabase(path.join(dataDir, 'ledger.sqlite'));
    for (const manifest of this.database.manifests()) this.ledgers.set(manifest.captureId, new Ledger(path.join(dataDir, manifest.captureId), manifest, this.database));
    this.shared = { shareId: info.shareId, project: info.header.sessions[0]?.project ?? 'unknown', sharedAt: info.header.createdAt,
      importedAt: info.importedAt, redactions: info.header.redactions.length, patchesEdited: info.header.patchesEdited.map(p => p.path ?? '').filter(Boolean) };
  }

  get(id: string): Ledger {
    const found = this.ledgers.get(id);
    if (!found) throw new Error(`No shared session has the ID ${id}.`);
    return found;
  }

  get ids(): string[] { return [...this.ledgers.keys()]; }
}

/** `wisdom team fetch` lists here, by teammate and session, which copies it brought. */
export const teamImportsFile = (dataDir: string) => path.join(dataDir, 'team-imports.json');

/** Every shared file imported into this project, kept in `.wisdom/shared/<share-id>/`. A file
 * dropped into `.wisdom/shared/` is imported by itself.
 */
export class SharedLibrary {
  private stores = new Map<string, SharedStore>();
  private lastPoll = 0;
  private numbers: Copies = {};

  /** A folder still `.importing` was cut off mid-import and is never read. One store that
   * cannot be opened is reported and skipped, so it never stops the daemon or the others.
   * `own`: the sessions recorded in this project, which an import by hand never copies.
   */
  constructor(readonly dir: string, private readonly own: () => string[] = () => []) {
    if (!fs.existsSync(dir)) return;
    this.finishRemovals();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.endsWith('.importing') || !fs.existsSync(path.join(dir, entry.name, 'info.json'))) continue;
      try { this.stores.set(entry.name, new SharedStore(path.join(dir, entry.name))); }
      catch (error) { console.error(`Could not open the shared copy in ${path.join(dir, entry.name)}: ${error instanceof Error ? error.message : error}`); }
    }
    this.number();
  }

  private get copiesFile(): string { return path.join(this.dir, 'copies.json'); }

  /** Read the copies' numbers, drop those of copies no longer here (their numbers stay used), and
   * number the copies that have none: those imported before numbers existed, in the order they came. */
  private number(): void {
    try { this.numbers = JSON.parse(fs.readFileSync(this.copiesFile, 'utf8')) as Copies; } catch { this.numbers = {}; }
    const before = JSON.stringify(this.numbers);
    for (const entry of Object.values(this.numbers)) for (const shareId of Object.keys(entry.copies)) if (!this.stores.has(shareId)) delete entry.copies[shareId];
    const unnumbered = this.all.flatMap(store => store.ids.filter(id => !this.numbers[id]?.copies[store.shared.shareId]).map(id => ({ store, id })))
      .sort((a, b) => a.store.shared.importedAt.localeCompare(b.store.shared.importedAt));
    for (const { store, id } of unnumbered) this.give(id, store.shared.shareId, recordsHash(this.recordIds(store, id)));
    if (JSON.stringify(this.numbers) !== before) this.saveNumbers();
  }

  private give(id: string, shareId: string, recordHash: string): number {
    const entry = this.numbers[id] ??= { last: 0, copies: {} };
    entry.last += 1;
    entry.copies[shareId] = { n: entry.last, hash: recordHash };
    return entry.last;
  }

  private saveNumbers(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJson(this.copiesFile, this.numbers);
  }

  private recordIds(store: SharedStore, id: string): Set<string> {
    return new Set(store.database.sql.prepare('SELECT id FROM records WHERE capture_id=?').all(id).map(row => String(row.id)));
  }

  /** Every copy of this session here, oldest number first. */
  copies(id: string): { store: SharedStore; n: number; records: number }[] {
    return this.all.filter(store => store.ids.includes(id))
      .map(store => ({ store, n: this.numbers[id]?.copies[store.shared.shareId]?.n ?? 0,
        records: Number(store.database.sql.prepare('SELECT count(*) AS n FROM records WHERE capture_id=?').get(id)!.n) }))
      .sort((a, b) => a.n - b.n);
  }

  get all(): SharedStore[] { return [...this.stores.values()]; }

  /** The copy of this session a read opens when several are here: the one with the most records
   * (records are only ever added), the newest number breaking a tie (policy 5.39). */
  best(id: string): SharedStore | undefined {
    return this.copies(id).reduce<{ store: SharedStore; records: number } | undefined>((a, b) => !a || b.records >= a.records ? b : a, undefined)?.store;
  }

  /** The session `ref` names, here or in any copy, and the store a read of it goes to: this
   * project's own recording first, else the copy `~N` names, else the best copy. Undefined when
   * nothing matches; a short form that fits several sessions is refused with the list, and so is
   * a copy number this session does not have (policy 5.39). */
  name(captures: SessionStore, ref: string): { captureId: string; store: SessionStore; copy?: CopyNote } | undefined {
    const named = this.resolve(captures, ref);
    if (!named) return undefined;
    const { id, number, own, fetched } = named;
    const copies = this.copies(id);
    if (own) {
      if (number) throw new Error(`${id} is recorded in this project, and reads show your own recording; ~${number} names a teammate's copy${copies.length ? `, which reads of your session never open` : ', and none is here'}.`);
      return { captureId: id, store: captures };
    }
    const best = this.best(id)!;
    const chosen = number ? copies.find(copy => copy.n === Number(number)) : copies.find(copy => copy.store === best);
    if (!chosen) throw new Error(`${id} has no copy ~${number} here. Its copies: ${copies.map(copy => `~${copy.n}`).join(', ')}.`);
    if (copies.length < 2) return { captureId: id, store: chosen.store };
    const latest = copies.find(copy => copy.store === best)!;
    const others = copies.filter(copy => copy !== chosen).map(copy => `~${copy.n} (${copy.records} records, ${this.origin(copy.store, fetched)})`);
    return { captureId: id, store: chosen.store, copy: { as: `${id}~${chosen.n}`, lines: [
      `copy ~${chosen.n} · ${chosen.records} records · ${chosen === latest ? 'the latest, which the plain ID opens' : `not the latest: the plain ID opens ~${latest.n}`} · also here: ${others.join(', ')}`] } };
  }

  /** `ref` split into the session it names (here or in any copy) and its `~N`, if any. */
  private resolve(captures: SessionStore, ref: string): { id: string; number?: string; own: boolean; fetched: Set<string> } | undefined {
    const [, base, number] = /^(.*)~(\d+)$/.exec(ref) ?? [undefined, ref, undefined];
    const fetched = this.fetchedIds();
    const candidates: Named[] = [
      ...captures.database.manifests().map(m => ({ captureId: m.captureId, harness: m.harness, startedAt: m.startedAt, origin: 'yours' })),
      ...this.all.flatMap(store => store.database.manifests().map(m => ({ captureId: m.captureId, harness: m.harness, startedAt: m.startedAt, origin: this.origin(store, fetched) }))),
    ];
    const named = nameOne(base, candidates);
    return named && { id: named.captureId, number, own: named.origin === 'yours', fetched };
  }

  /** `wisdom import --remove`: take out the copies of a session imported by hand, or the one
   * `~N` names. A copy a team fetch brought is not this command's: it goes when the team deletes
   * the session, or a newer version replaces it (policy 5.39). Its number stays used. */
  removeByHand(captures: SessionStore, ref: string): { captureId: string; removed: number[]; stays: number[] } {
    const named = this.resolve(captures, ref);
    if (!named) throw new Error(`No shared session matches "${ref}". wisdom glance lists them.`);
    const { id, number, own, fetched } = named;
    const copies = this.copies(id);
    if (own && !copies.length) throw new Error(`${id} is recorded in this project, not imported: --remove takes out a teammate's copy, never your own recording.`);
    const isFetched = (copy: { store: SharedStore }) => fetched.has(copy.store.shared.shareId);
    const why = 'it came with wisdom team fetch for a commit, and goes when the team deletes the session or a newer version replaces it';
    let chosen = copies.filter(copy => !isFetched(copy));
    if (number) {
      const copy = copies.find(c => c.n === Number(number));
      if (!copy) throw new Error(`${id} has no copy ~${number} here. Its copies: ${copies.map(c => `~${c.n}`).join(', ')}.`);
      if (isFetched(copy)) throw new Error(`~${number} of ${id} stays: ${why}.`);
      chosen = [copy];
    }
    if (!chosen.length) throw new Error(`${id} has no copy imported by hand here. ${copies.map(c => `~${c.n}`).join(', ')} stay${copies.length === 1 ? 's' : ''}: ${why}.`);
    for (const copy of chosen) this.dropSession(copy.store, id);
    return { captureId: id, removed: chosen.map(c => c.n), stays: copies.filter(c => !chosen.includes(c)).map(c => c.n) };
  }

  /** Take one session out of a copy: the whole copy when it holds only that session, else that
   * session's records and folder, the file's other sessions staying. */
  private dropSession(store: SharedStore, id: string): void {
    const shareId = store.shared.shareId;
    if (store.ids.length === 1) { this.remove(shareId); return; }
    store.database.close();
    const database = new LedgerDatabase(path.join(store.dataDir, 'ledger.sqlite'));
    try {
      database.sql.exec('BEGIN');
      database.sql.prepare('DELETE FROM records WHERE capture_id=?').run(id);
      database.sql.prepare('DELETE FROM captures WHERE id=?').run(id);
      database.sql.exec('COMMIT');
    } finally { database.close(); }
    fs.rmSync(path.join(store.dataDir, id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    this.stores.set(shareId, new SharedStore(store.dataDir));
    delete this.numbers[id]?.copies[shareId];
    this.saveNumbers();
  }

  /** Where a copy came from, as reads say it. */
  private origin(store: SharedStore, fetched: Set<string>): string {
    return fetched.has(store.shared.shareId) ? 'fetched for a commit' : `shared with you from ${store.shared.project}`;
  }

  /** The copies `wisdom team fetch` brought, as opposed to those imported by hand. */
  private fetchedIds(): Set<string> {
    try {
      const imports = JSON.parse(fs.readFileSync(teamImportsFile(path.dirname(this.dir)), 'utf8')) as Record<string, { shareId?: unknown }>;
      return new Set(Object.values(imports).map(entry => entry?.shareId).filter((id): id is string => typeof id === 'string'));
    } catch { return new Set(); }
  }

  /** Each teammate's session here once, as its fullest copy shows it. */
  sessions(): SharedSession[] {
    const fetched = this.fetchedIds();
    return [...new Set(this.all.flatMap(store => store.ids))].map(id => {
      const store = this.best(id)!;
      const { manifest } = store.get(id);
      return { captureId: id, harness: manifest.harness, startedAt: manifest.startedAt, project: store.shared.project, sharedAt: store.shared.sharedAt,
        turns: turnsIn(store, id), fetched: this.copies(id).every(copy => fetched.has(copy.store.shared.shareId)) };
    });
  }

  /** Build a read-only store from a share file. The same file imported twice is one store.
   * `import` is a team fetch's: it keeps all it brings, as it owns its copies, replacing and
   * deleting them itself (policy 5.39). `importByHand` (`wisdom import`, a file dropped into the
   * folder): a session recorded in this project is not copied, nor one whose records a copy here
   * already holds (the same, or an older export), so only what adds something gets a new number;
   * no store when nothing was kept. */
  import(file: string): Imported & { store: SharedStore } { return this.add(file, false) as Imported & { store: SharedStore }; }

  importByHand(file: string): Imported { return this.add(file, true); }

  private add(file: string, byHand: boolean): Imported {
    const bytes = fs.readFileSync(file);
    const shareId = hash(bytes).slice(0, 16);
    const existing = this.stores.get(shareId);
    if (existing) return { store: existing, added: false, header: (JSON.parse(fs.readFileSync(path.join(existing.dataDir, 'info.json'), 'utf8')) as StoreInfo).header,
      sessions: existing.database.manifests().map(manifest => ({ captureId: manifest.captureId, harness: manifest.harness, state: 'here', copy: this.numbers[manifest.captureId]?.copies[shareId]?.n })) };
    const share = readShare(file);
    const ids = new Set(share.manifests.map(manifest => manifest.captureId));
    for (const id of ids) if (!safeId.test(id)) throw new Error(`${file} names a session with an unsafe ID: ${JSON.stringify(id)}.`);
    for (const { captureId, path: name } of share.files) {
      if (!ids.has(captureId) || !safeFile.test(name)) throw new Error(`${file} holds a file Wisdom will not write: ${JSON.stringify(`${captureId}/${name}`)}.`);
    }
    if (share.records.some(({ captureId, record }) => !ids.has(captureId) || record.captureId !== captureId)) throw new Error(`${file} holds records for a session it does not describe.`);

    const own = byHand ? new Set(this.own()) : new Set<string>();
    const sessions: ImportedSession[] = [];
    const kept = new Map<string, string>();
    for (const manifest of share.manifests) {
      const id = manifest.captureId;
      const records = new Set(share.records.filter(r => r.captureId === id).map(r => r.record.id));
      const recordHash = recordsHash(records);
      const outcome = (state: ImportedSession['state'], copy?: number) => sessions.push({ captureId: id, harness: manifest.harness, state, ...(copy ? { copy } : {}) });
      if (own.has(id)) { outcome('yours'); continue; }
      if (byHand) {
        const same = this.copies(id).find(copy => this.numbers[id]?.copies[copy.store.shared.shareId]?.hash === recordHash);
        if (same) { outcome('here', same.n); continue; }
        const holder = this.copies(id).filter(copy => [...records].every(record => this.recordIds(copy.store, id).has(record))).pop();
        if (holder) { outcome('older', holder.n); continue; }
      }
      kept.set(id, recordHash);
      outcome('new');
    }
    if (!kept.size && byHand) return { added: false, sessions, header: share.header };

    const target = path.join(this.dir, shareId);
    const building = `${target}.importing`;
    fs.rmSync(building, { recursive: true, force: true });
    fs.mkdirSync(building, { recursive: true });
    fs.writeFileSync(path.join(building, 'share.wisdom-share'), bytes);
    const database = new LedgerDatabase(path.join(building, 'ledger.sqlite'));
    try {
      database.sql.exec('BEGIN');
      for (const manifest of share.manifests) if (kept.has(manifest.captureId)) database.saveManifest(manifest);
      for (const { captureId, record } of share.records) if (kept.has(captureId)) database.insert(record);
      database.sql.exec('COMMIT');
    } finally { database.close(); }
    for (const { captureId, path: name, encoding, content } of share.files) {
      if (!kept.has(captureId)) continue;
      const out = path.join(building, captureId, name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, encoding === 'utf8' ? content : Buffer.from(content, 'base64'));
    }
    writeJson(path.join(building, 'info.json'), { shareId, sourceName: path.basename(file), importedAt: new Date().toISOString(), header: share.header } satisfies StoreInfo);
    fs.renameSync(building, target);
    const store = new SharedStore(target);
    this.stores.set(shareId, store);
    for (const session of sessions) if (session.state === 'new') {
      session.copy = this.give(session.captureId, shareId, kept.get(session.captureId)!);
      session.turns = turnsIn(store, session.captureId);
    }
    this.saveNumbers();
    return { store, added: true, sessions, header: share.header };
  }

  /** Import files dropped into the shared folder once they have stopped changing. A file
   * that cannot be imported is renamed `.rejected`, and the reason goes to the daemon log.
   */
  poll(now = Date.now()): void {
    if (now - this.lastPoll < 2000 || !fs.existsSync(this.dir)) return;
    this.lastPoll = now;
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.wisdom-share')) continue;
      const file = path.join(this.dir, entry.name);
      if (now - fs.statSync(file).mtimeMs < 2000) continue;
      try { this.importByHand(file); fs.rmSync(file); }
      catch (error) {
        console.error(`Could not import ${file}: ${error instanceof Error ? error.message : error}`);
        fs.renameSync(file, `${file}.rejected`);
      }
    }
  }

  /** Take one teammate's copy out (a newer version replaced it, or the team deleted it). True
   * once its folder is gone. It is listed in `removing.json` first, so a removal cut short (a
   * file held open for a moment, a killed daemon) is finished later, never forgotten. Copies
   * imported by hand are never passed here. Its numbers stay used, unless `forget` (the team
   * deleted the session): then a session left with no copy here leaves no trace, its numbering too. */
  remove(shareId: string, { forget = false } = {}): boolean {
    if (!SHARE_ID.test(shareId)) return false;
    const store = this.stores.get(shareId);
    store?.database.close();
    this.stores.delete(shareId);
    let renumbered = false;
    for (const [id, entry] of Object.entries(this.numbers)) if (entry.copies[shareId]) {
      delete entry.copies[shareId];
      if (forget && !Object.keys(entry.copies).length) delete this.numbers[id];
      renumbered = true;
    }
    if (renumbered) this.saveNumbers();
    this.setPending(shareId, true);
    return this.deleteFolder(shareId);
  }

  /** Copies whose removal has not finished yet. */
  get pending(): string[] {
    try { return (JSON.parse(fs.readFileSync(this.pendingFile, 'utf8')) as unknown[]).filter((id): id is string => typeof id === 'string' && SHARE_ID.test(id)); }
    catch { return []; }
  }

  /** Finish removals left half done: those listed as pending, and any folder missing its
   * `info.json` (only a cut-short removal leaves one: an import writes it before its folder gets
   * its name). Runs when the library opens, before any store is, and at each team fetch. */
  finishRemovals(): void {
    if (!fs.existsSync(this.dir)) return;
    const broken = fs.readdirSync(this.dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && SHARE_ID.test(entry.name) && !this.stores.has(entry.name) && !fs.existsSync(path.join(this.dir, entry.name, 'info.json')))
      .map(entry => entry.name);
    for (const id of new Set([...this.pending, ...broken])) {
      if (this.stores.has(id)) { this.stores.get(id)!.database.close(); this.stores.delete(id); }
      this.setPending(id, true);
      this.deleteFolder(id);
    }
  }

  private get pendingFile(): string { return path.join(this.dir, 'removing.json'); }

  private setPending(shareId: string, on: boolean): void {
    const now = this.pending.filter(id => id !== shareId);
    if (on) now.push(shareId);
    if (!now.length) { fs.rmSync(this.pendingFile, { force: true }); return; }
    fs.mkdirSync(this.dir, { recursive: true });
    writeJson(this.pendingFile, now);
  }

  /** Delete a copy's folder. Windows refuses to delete a file another program holds open, even
   * for a moment (a virus scanner reading a file just written), so it retries for a few seconds. */
  private deleteFolder(shareId: string): boolean {
    const folder = path.join(this.dir, shareId);
    try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    catch (error) { console.error(`Could not remove ${folder} yet: ${error instanceof Error ? error.message : error}. Wisdom tries again at the next team fetch and when it starts.`); }
    const gone = !fs.existsSync(folder);
    if (gone) this.setPending(shareId, false);
    return gone;
  }

  close(): void { for (const store of this.all) store.database.close(); }
}

/** A ledger read goes to whichever store holds the session: this project's own first, then
 * shared copies. `latest` and the plain session list belong to this project.
 */
export async function readLedger(captures: Captures, library: SharedLibrary, input: unknown): Promise<string> {
  const ref = (input as { capture?: unknown })?.capture;
  const named = typeof ref === 'string' && ref !== 'latest' ? library.name(captures, ref) : undefined;
  // A commit's steps can be in this project's sessions or in teammates' fetched copies.
  const stores = (id: string) => captures.database.manifests().some(m => m.captureId === id) ? captures : library.best(id);
  if (named && named.store !== captures) return ledger(named.store, { ...(input as object), capture: named.captureId }, [], undefined, named.copy);
  // A search builds its index first, letting other requests in between sessions.
  await prepareSearch(captures, input, library.sessions(), stores);
  return ledger(captures, input, library.sessions(), stores);
}

/** A dashboard read, routed the same way. Exports stay with this project's own sessions. */
export function readView(captures: Captures, library: SharedLibrary, request: ViewRequest): unknown {
  // Each session once, from its fullest copy; `fetched` ones the dashboard leaves out of its list.
  if (request.view === 'shared') return { sessions: library.sessions().flatMap(session => sharedSessions(library.best(session.captureId)!)
    .filter(row => (row as { captureId: string }).captureId === session.captureId).map(row => ({ ...row, fetched: session.fetched }))) };
  const ref = 'captureId' in request ? request.captureId : request.view === 'transcript' || request.view === 'markdown' ? request.capture : undefined;
  const named = ref ? library.name(captures, ref) : undefined;
  if (!named) return view(captures, request);
  return view(named.store, 'captureId' in request ? { ...request, captureId: named.captureId } : { ...request, capture: named.captureId } as typeof request);
}

/** A shared store's sessions as the dashboard lists them, each marked as shared. */
function sharedSessions(store: SharedStore) {
  const roots = [...new Set(store.database.manifests().map(manifest => manifest.workspaceRoot))];
  return roots.flatMap(workspaceRoot => (stats(store, { workspaceRoot }) as { sessions: object[] }).sessions);
}
