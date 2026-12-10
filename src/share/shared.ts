import fs from 'node:fs';
import path from 'node:path';
import type { Captures } from '../record/captures.js';
import { LedgerDatabase } from '../storage/database.js';
import { ledger, prepareSearch } from '../read/discovery.js';
import { Ledger, hash, writeJson } from '../storage/ledger.js';
import type { ViewRequest } from '../core/schema.js';
import { readShare, type ShareFile } from './share.js';
import { stats } from '../read/stats.js';
import type { CopyNote, Lookup, SessionStore, SharedInfo, SharedSession } from '../storage/store.js';
import { view } from '../read/views.js';
import { names } from '../read/names.js';
import { recorderIn } from '../team/gitrefs.js';
import { loadFilters } from '../read-filters/load.js';

// A shared file names its own sessions and files. Anything outside these shapes could write
// outside the store's folder, so it is refused.
const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A copy's folder: 16 hex characters of its share file's hash (for a share, of the file with a mark, so
 * one never shares a folder with a fetched copy of the same file). */
const SHARE_ID = /^[a-f0-9]{16}$/;
const safeFile =/^(?:payloads\/[a-f0-9]{64}|native-session\.jsonl|subagents\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl)$/;

interface StoreInfo { shareId: string; sourceName: string; importedAt: string; header: ShareFile['header'] }

/** What a hand import did with each session in the file (policy 5.41): a new share, the share this
 * same file already made, or refused as this project's own recording. */
export interface ImportedSession {
  captureId: string;
  harness: string;
  state: 'new' | 'here' | 'yours';
  /** The share that holds it here. */
  share?: string;
  /** A new share's turns. */
  turns?: number;
}

/** What a hand import did, and who the file is from. */
export interface Imported { store?: SharedStore; added: boolean; sessions: ImportedSession[]; header: ShareFile['header'] }

/** A session's turns in a store: its prompts, subagents' left out. */
export const turnsIn = (store: SessionStore, id: string) => Number(store.database.sql.prepare(
  `SELECT count(*) AS n FROM records WHERE capture_id=? AND type='input' AND json_extract(body,'$.agentId') IS NULL`).get(id)!.n);

/** A share's ID: 8 hex characters of the hash of its folder and session, so the same file read
 * twice is the same share, and every other import is a new one (policy 5.41). */
export const shareKey = (folder: string, captureId: string) => hash(`${folder}/${captureId}`).slice(0, 8);

/** What a name opened: the session inside its store, and how a read introduces it. */
export interface NamedSession { captureId: string; store: SessionStore; kind: 'own' | 'share' | 'fetched'; name: string; copy?: CopyNote }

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

/** Every shared file imported into this project, kept in `.wisdom/shared/<folder>/`, in two worlds
 * (policy 5.41): copies a team fetch brought (listed in `team-imports.json` by recorder and session,
 * the team's read-only evidence for commits), and shares (every import by hand, each session in it
 * named by its share ID, the person's to keep or remove). A file dropped into `.wisdom/shared/` is
 * imported by hand by itself.
 */
export class SharedLibrary {
  private stores = new Map<string, SharedStore>();
  private lastPoll = 0;

  /** A folder still `.importing` was cut off mid-import and is never read. One store that
   * cannot be opened is reported and skipped, so it never stops the daemon or the others.
   * `own`: the sessions recorded in this project, which an import by hand never copies.
   */
  constructor(readonly dir: string, private readonly own: () => string[] = () => []) {
    if (!fs.existsSync(dir)) return;
    this.finishRemovals();
    // 0.8.0 numbered copies; numbers are gone, and every copy stays (policy 5.41).
    fs.rmSync(path.join(dir, 'copies.json'), { force: true });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.endsWith('.importing') || !fs.existsSync(path.join(dir, entry.name, 'info.json'))) continue;
      try { this.stores.set(entry.name, new SharedStore(path.join(dir, entry.name))); }
      catch (error) { console.error(`Could not open the shared copy in ${path.join(dir, entry.name)}: ${error instanceof Error ? error.message : error}`); }
    }
  }

  get all(): SharedStore[] { return [...this.stores.values()]; }

  /** The copies a team fetch brought: folder → the recorder whose session it holds. */
  private fetched(): Map<string, string> {
    try {
      const imports = JSON.parse(fs.readFileSync(teamImportsFile(path.dirname(this.dir)), 'utf8')) as Record<string, { shareId?: unknown }>;
      return new Map(Object.entries(imports).filter(([, entry]) => typeof entry?.shareId === 'string').map(([key, entry]) => [entry.shareId as string, key.split('/')[0]]));
    } catch { return new Map(); }
  }

  /** Every teammate's session here: each share, and each fetched session under its name (its
   * session ID, or recorder/session ID when another session here has that ID). */
  sessions(ownIds: Iterable<string> = this.own()): SharedSession[] {
    const fetched = this.fetched();
    const own = new Set(ownIds);
    const out: SharedSession[] = [];
    for (const [folder, store] of this.stores) {
      const recorder = fetched.get(folder);
      for (const manifest of store.database.manifests()) {
        const id = manifest.captureId;
        out.push({ name: recorder ? id : shareKey(folder, id), captureId: id, harness: manifest.harness, startedAt: manifest.startedAt,
          project: store.shared.project, sharedAt: store.shared.sharedAt, turns: turnsIn(store, id), store, ...(recorder ? { fetched: true, recorder } : {}) });
      }
    }
    // A fetched session's plain ID names it only when nothing else here goes by that ID.
    const held = new Map<string, number>();
    for (const id of [...own, ...out.filter(s => s.fetched).map(s => s.captureId)]) held.set(id, (held.get(id) ?? 0) + 1);
    for (const s of out) if (s.fetched && held.get(s.captureId)! > 1) s.name = `${s.recorder}/${s.captureId}`;
    return out;
  }

  /** The store that holds a session for commit evidence (policy 5.41): this project's own when the
   * recorder is this one, a fetched copy when it is a teammate's. With no recorder (a record from
   * before records named one), the one session here with that ID, own or fetched; none when there
   * are several. Shares are never a commit's evidence. */
  lookup(captures: SessionStore): Lookup {
    const me = recorderIn(path.dirname(this.dir));
    let held: SharedSession[] | undefined;
    const fetched = () => held ??= this.sessions([]).filter(s => s.fetched);
    return (id, recorder) => {
      const own = captures.database.manifests().some(m => m.captureId === id) ? captures : undefined;
      if (recorder) return recorder === me ? own : fetched().find(s => s.recorder === recorder && s.captureId === id)?.store;
      const all = [...(own ? [own] : []), ...fetched().filter(s => s.captureId === id).map(s => s.store)];
      return all.length === 1 ? all[0] : undefined;
    };
  }

  /** The session `ref` names (policy 5.41): this project's own by its ID; a share by its share ID; a
   * teammate's session by its ID, or recorder/ID: its fetched copy, else the one share made from it.
   * IDs take any start of 8 characters or more. Undefined when nothing matches; refused with the
   * list when several do, never guessed. */
  name(captures: SessionStore, ref: string): NamedSession | undefined {
    if (/~\d+$/.test(ref)) throw new Error(`"${ref}": copy numbers are gone since Wisdom 0.8.1. A session shared with you is named by its share ID: wisdom glance lists them.`);
    const me = recorderIn(path.dirname(this.dir));
    const own = captures.database.manifests();
    const shared = this.sessions(own.map(m => m.captureId));
    const ownNamed = (m: typeof own[number]): NamedSession => ({ captureId: m.captureId, store: captures, kind: 'own', name: m.captureId });
    const sharedNamed = (s: SharedSession): NamedSession => ({ captureId: s.captureId, store: s.store, kind: s.fetched ? 'fetched' : 'share', name: s.name, copy: copyNote(s) });
    const pick = (found: NamedSession[], what: string): NamedSession | undefined => {
      if (found.length > 1) throw new Error(choices(ref, what, found));
      return found[0];
    };
    // Recorder/ID: a fetched session, or your own when the recorder is this project's.
    const slash = ref.indexOf('/');
    if (slash > 0) {
      const [recorder, id] = [ref.slice(0, slash), ref.slice(slash + 1)];
      if (recorder === me) return pick(own.filter(m => names(m.captureId, id)).map(ownNamed), 'sessions of yours');
      return pick(shared.filter(s => s.fetched && s.recorder === recorder && names(s.captureId, id)).map(sharedNamed), 'fetched sessions');
    }
    // An exact name first: a session ID, a share ID.
    const exactOwn = own.find(m => m.captureId === ref);
    if (exactOwn) return ownNamed(exactOwn);
    const exactShare = shared.filter(s => !s.fetched && s.name === ref);
    if (exactShare.length) return pick(exactShare.map(sharedNamed), 'shares');
    const ids = [...new Set([...own.map(m => m.captureId), ...shared.map(s => s.captureId)])];
    const byId = ids.includes(ref) ? [ref] : ids.filter(id => names(id, ref));
    const byShare = byId.includes(ref) ? [] : shared.filter(s => !s.fetched && names(s.name, ref));
    if (byId.length + byShare.length > 1) {
      const list = [...byId.map(id => describeId(id, own, shared)), ...byShare.map(s => `${s.name}  ${s.harness}  share of session ${s.captureId} from ${s.project}, shared ${minute(s.sharedAt)}`)];
      throw new Error([`"${ref}" matches ${list.length} sessions; give more of the ID:`, ...list.map(line => `  ${line}`)].join('\n'));
    }
    if (byShare.length) return sharedNamed(byShare[0]);
    const id = byId[0];
    if (!id) return undefined;
    const mine = own.find(m => m.captureId === id);
    if (mine) return ownNamed(mine);
    const fetched = shared.filter(s => s.fetched && s.captureId === id);
    if (fetched.length) return pick(fetched.map(sharedNamed), 'fetched sessions, recorded on different machines');
    return pick(shared.filter(s => !s.fetched && s.captureId === id).map(sharedNamed), 'shares of it');
  }

  /** `wisdom import --remove`: take out one share, named by its share ID, or by its session ID when
   * only one share holds that session. A fetched session is not this command's: it goes when the
   * team deletes it, or a newer version replaces it (policy 5.41). */
  removeByHand(captures: SessionStore, ref: string): { share: string; captureId: string } {
    // A session ID names its shares here, whatever a read of it would open (the fetched copy first).
    const shares = this.sessions(captures.database.manifests().map(m => m.captureId)).filter(s => !s.fetched);
    if (!shares.some(s => names(s.name, ref))) {
      const ofSession = shares.filter(s => names(s.captureId, ref));
      if (new Set(ofSession.map(s => s.captureId)).size === 1) {
        if (ofSession.length > 1) throw new Error(choices(ref, 'shares of it', ofSession.map(s => ({ captureId: s.captureId, store: s.store, kind: 'share', name: s.name }))));
        this.dropSession(ofSession[0].store as SharedStore, ofSession[0].captureId);
        return { share: ofSession[0].name, captureId: ofSession[0].captureId };
      }
    }
    const named = this.name(captures, ref);
    if (!named) throw new Error(`No share matches "${ref}". wisdom glance lists them.`);
    if (named.kind === 'own') throw new Error(`${named.captureId} is recorded in this project, not imported: --remove takes out a share, never your own recording.`);
    if (named.kind === 'fetched') throw new Error(`${named.name} stays: it came with wisdom team fetch for a commit, and goes when the team deletes the session or a newer version replaces it.`);
    this.dropSession(named.store as SharedStore, named.captureId);
    return { share: named.name, captureId: named.captureId };
  }

  /** The shares made from this session: what a team delete leaves, each said by its share ID. */
  sharesOf(id: string): string[] {
    return this.sessions([]).filter(s => !s.fetched && s.captureId === id).map(s => s.name);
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
  }

  /** Build a read-only store from a share file. The same file imported twice is one store.
   * `import` is a team fetch's: it keeps all it brings, as it owns its copies, replacing and
   * deleting them itself. `importByHand` (`wisdom import`, a file dropped into the folder) makes
   * shares: every session in the file but this project's own, with no duplicate check (policy
   * 5.41); no store when nothing was kept. The two never share a folder. */
  import(file: string): Imported & { store: SharedStore } { return this.add(file, false) as Imported & { store: SharedStore }; }

  importByHand(file: string): Imported { return this.add(file, true); }

  private add(file: string, byHand: boolean): Imported {
    const bytes = fs.readFileSync(file);
    const shareId = (byHand ? hash(Buffer.concat([Buffer.from('hand\n'), bytes])) : hash(bytes)).slice(0, 16);
    const existing = this.stores.get(shareId);
    if (existing) return { store: existing, added: false, header: (JSON.parse(fs.readFileSync(path.join(existing.dataDir, 'info.json'), 'utf8')) as StoreInfo).header,
      sessions: existing.database.manifests().map(manifest => ({ captureId: manifest.captureId, harness: manifest.harness, state: 'here', share: byHand ? shareKey(shareId, manifest.captureId) : undefined })) };
    const share = readShare(file);
    const ids = new Set(share.manifests.map(manifest => manifest.captureId));
    for (const id of ids) if (!safeId.test(id)) throw new Error(`${file} names a session with an unsafe ID: ${JSON.stringify(id)}.`);
    for (const { captureId, path: name } of share.files) {
      if (!ids.has(captureId) || !safeFile.test(name)) throw new Error(`${file} holds a file Wisdom will not write: ${JSON.stringify(`${captureId}/${name}`)}.`);
    }
    if (share.records.some(({ captureId, record }) => !ids.has(captureId) || record.captureId !== captureId)) throw new Error(`${file} holds records for a session it does not describe.`);

    const own = byHand ? new Set(this.own()) : new Set<string>();
    const sessions: ImportedSession[] = share.manifests.map(manifest => ({ captureId: manifest.captureId, harness: manifest.harness, state: own.has(manifest.captureId) ? 'yours' : 'new' }));
    const kept = new Set(sessions.filter(session => session.state === 'new').map(session => session.captureId));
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
      if (byHand) session.share = shareKey(shareId, session.captureId);
      session.turns = turnsIn(store, session.captureId);
    }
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

  /** Take one copy's folder out (a fetched copy a newer version replaced or the team deleted, or a
   * share removed by hand). True once its folder is gone. It is listed in `removing.json` first,
   * so a removal cut short (a file held open for a moment, a killed daemon) is finished later,
   * never forgotten. */
  remove(shareId: string): boolean {
    if (!SHARE_ID.test(shareId)) return false;
    const store = this.stores.get(shareId);
    store?.database.close();
    this.stores.delete(shareId);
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

/** How a read introduces a share or a fetched session, under the shared copy's own lines. `as` is
 * what its continue requests send, so paging stays on it. */
function copyNote(s: SharedSession): CopyNote {
  return s.fetched
    ? { as: s.name, lines: [`fetched for a commit · the team's copy of ${s.recorder ? `recorder ${s.recorder.slice(0, 8)}'s` : 'a teammate\'s'} session, read-only: read through its commits; never cloned, handed off from or removed by hand`] }
    : { as: s.name, lines: [`share ${s.name} · session ${s.captureId} · yours: clone or hand off from it; remove it with wisdom import --remove ${s.name}`] };
}

const minute = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}Z`;

/** One line per session an ID fits, for an error that lists them. */
function describeId(id: string, own: { captureId: string; harness: string; startedAt: string }[], shared: SharedSession[]): string {
  const mine = own.find(m => m.captureId === id);
  if (mine) return `${id}  ${mine.harness}  ${minute(mine.startedAt)}  yours`;
  const fetched = shared.filter(s => s.fetched && s.captureId === id);
  const s = fetched[0] ?? shared.find(x => x.captureId === id)!;
  return `${id}  ${s.harness}  ${minute(s.startedAt)}  ${fetched.length ? 'fetched for a commit' : 'shared with you'}`;
}

/** The error for a name that fits several: each by the name that opens it. */
function choices(ref: string, what: string, found: NamedSession[]): string {
  return [`"${ref}" fits ${found.length} ${what}; name one:`, ...[...found].sort((a, b) => a.name.localeCompare(b.name)).map(n => `  ${n.name}${n.kind === 'share' ? `  share of session ${n.captureId}` : n.kind === 'fetched' ? '  fetched for a commit' : ''}`)].join('\n');
}

/** A ledger read goes to whichever store holds the session: this project's own, a share, or a
 * fetched copy, by name (policy 5.41). `latest` and the plain session list belong to this project.
 */
export async function readLedger(captures: Captures, library: SharedLibrary, input: unknown): Promise<string> {
  const ref = (input as { capture?: unknown })?.capture;
  const named = typeof ref === 'string' && ref !== 'latest' ? library.name(captures, ref) : undefined;
  // A commit's steps can be in this project's sessions or in teammates' fetched copies, each found by its recorder.
  const lookup = library.lookup(captures);
  // Filters are this project's, whichever store holds the session; found only for an open.
  const asked = input as { open?: unknown; filter?: unknown; raw?: unknown };
  const filters = asked?.open && !asked.raw ? await loadFilters(Array.isArray(asked.filter) ? asked.filter.map(String) : [], captures.dataDir, path.dirname(captures.dataDir)) : undefined;
  if (named && named.store !== captures) return ledger(named.store, { ...(input as object), capture: named.captureId }, [], undefined, named.copy, filters);
  const request = named ? { ...(input as object), capture: named.captureId } : input;
  // A search builds its index first, letting other requests in between sessions.
  const shared = library.sessions(captures.database.manifests().map(m => m.captureId));
  await prepareSearch(captures, request, shared);
  return ledger(captures, request, shared, lookup, undefined, filters);
}

/** A dashboard read, routed the same way. Exports stay with this project's own sessions. */
export function readView(captures: Captures, library: SharedLibrary, request: ViewRequest): unknown {
  // Each share once, under its share ID; fetched sessions, which the dashboard leaves out of its list, under their names.
  if (request.view === 'shared') return { sessions: library.sessions(captures.database.manifests().map(m => m.captureId)).flatMap(session =>
    sharedSessions(session.store as SharedStore).filter(row => (row as { captureId: string }).captureId === session.captureId)
      .map(row => ({ ...row, captureId: session.name, sessionId: session.captureId, ...(session.fetched ? { fetched: true } : {}) }))) };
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
