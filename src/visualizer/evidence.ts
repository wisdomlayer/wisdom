/**
 * Where the Commits builder's sessions come from, and the two checks it re-runs on them.
 *
 * `storeEvidence` wraps any session stores: the step check is discovery.ts's `checkStep` (a
 * step's file hashes and patch against its session), the guide check is guides.ts's
 * `checkGuide`, both the same code `glance --commit` and `wisdom team check` use. Turns are
 * assembled by conversation.ts, as the Usage dashboard shows them, never cut (docs/policy.md).
 *
 * `remoteSessions` is the team source: the session refs a fetch brought into a clone (a CI
 * runner's), each share file imported read-only, the deletion list applied.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refSafe } from '../team/gitrefs.js';
import { readDeleted } from '../team/team.js';
import { commitData } from '../commit-data/index.js';
import { checkGuide } from '../team/guides.js';
import { checkStep } from '../read/discovery.js';
import { forRecord, type Lookup } from '../storage/store.js';
import { conversation } from '../read/conversation.js';
import { EvidenceReader } from '../storage/evidence.js';
import { SharedLibrary } from '../share/shared.js';
import type { LedgerRecord } from '../core/schema.js';
import type { SessionStore } from '../storage/store.js';
import type { Evidence } from './build.js';

/** The user's own inputs, in recorded order: the ledger's turns (t1, t2, ...). */
function turnRecords(store: SessionStore, id: string): LedgerRecord[] {
  return store.database.records(`capture_id=? AND type='input'`, [id], 'ORDER BY seq').filter(r => !r.agentId && !r.internalAgent);
}

const TITLE = 120;
function promptText(store: SessionStore, record: LedgerRecord): string {
  try {
    const raw = new EvidenceReader(store).read(record, 'data');
    const text = raw === undefined ? '' : String(JSON.parse(raw)?.text ?? '');
    return text;
  } catch { return ''; }
}
const when = (record: LedgerRecord) => record.sourceTimestamp ?? record.observedAt;

/** `lookup` finds a session by its ID and recorder (policy 5.41). `version`: a session's version
 * when known (a team session's ref), so unchanged turns are reused. */
export function storeEvidence(lookup: Lookup, ids: () => string[], version?: (id: string, recorder?: string) => string | undefined): Evidence {
  const has = (id: string, recorder?: string) => { const store = lookup(id, recorder); if (!store) return undefined; try { store.get(id); return store; } catch { return undefined; } };
  return {
    session(id, recorder) {
      const store = has(id, recorder);
      if (!store) return undefined;
      const manifest = store.get(id).manifest;
      const turns = turnRecords(store, id);
      const title = turns.length ? promptText(store, turns[0]).replace(/\s+/g, ' ').trim().slice(0, TITLE) : '';
      const last = turns.at(-1);
      return { harness: manifest.harness, title, turns: turns.length, lastActiveAt: manifest.endedAt ?? (last ? when(last) : manifest.startedAt) };
    },
    ...(version ? { version } : {}),
    step: (step, record) => checkStep(forRecord(lookup, record), step),
    guide: (text, record) => checkGuide(text, record, lookup, ids),
    turns(id, recorder) {
      const store = has(id, recorder);
      if (!store) return [];
      return turnRecords(store, id).map((record, k) => ({
        turn: k + 1, at: when(record), request: promptText(store, record),
        items: () => conversation(store, { captureId: id, requestId: record.id }).items,
      }));
    },
  };
}

/** The sessions a fetch brought into this clone, as read-only stores in `dir` (a cache folder
 * reused between builds: the same share file is imported once, and a version no longer fetched is
 * removed). Deleted sessions are skipped. Its own cache, never the daemon's `.wisdom/shared/`:
 * opening that library finishes the daemon's removals. `close` when done. */
export interface RemoteSessions {
  /** A session by its ID and recorder; with no recorder (an older record), the one fetched session with that ID. */
  stores: Lookup;
  /** Every fetched session with this ID, whoever recorded it. */
  all: (id: string) => SessionStore[];
  ids: () => string[];
  version: (id: string, recorder?: string) => string | undefined;
  close: () => void;
}

export function remoteSessions(project: string, dir: string): RemoteSessions {
  const library = new SharedLibrary(dir);
  const deleted = new Set(readDeleted(project).map(d => d.key));
  // Keyed by recorder and session ID: two recorders' sessions under one ID stay apart (policy 5.41).
  const held: { recorder: string; id: string; store: SessionStore; version: string }[] = [];
  const used = new Set<string>();
  const sessions = commitData(project).sessions;
  for (const [key, sha] of sessions.list('team')) {
    if (deleted.has(key)) continue;
    const bytes = sessions.file(sha, 'session.wisdom-share');
    if (!bytes) continue;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-commits-'));
    try {
      const file = path.join(temp, `${refSafe(key)}.wisdom-share`);
      fs.writeFileSync(file, bytes);
      const { store } = library.import(file);
      used.add(store.shared.shareId);
      const recorder = key.split('/')[0];
      for (const id of store.ids) held.push({ recorder, id, store, version: sha });
    } catch (error) {
      console.error(`Could not read the session ${key}: ${error instanceof Error ? error.message : error}`);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  for (const store of library.all) if (!used.has(store.shared.shareId)) library.remove(store.shared.shareId);
  const find = (id: string, recorder?: string) => {
    const matching = held.filter(h => h.id === id && (!recorder || h.recorder === recorder));
    return matching.length === 1 ? matching[0] : undefined;
  };
  return { stores: (id, recorder) => find(id, recorder)?.store, all: id => held.filter(h => h.id === id).map(h => h.store),
    ids: () => [...new Set(held.map(h => h.id))], version: (id, recorder) => find(id, recorder)?.version, close: () => library.close() };
}
