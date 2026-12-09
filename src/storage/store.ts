import type { LedgerDatabase } from './database.js';
import type { Ledger } from './ledger.js';

/** Where a shared copy came from, shown wherever it is read. */
export interface SharedInfo {
  shareId: string;
  /** The sender's project folder name. */
  project: string;
  sharedAt: string;
  importedAt: string;
  /** How many values the sender redacted, and the patches those redactions edited. */
  redactions: number;
  patchesEdited: string[];
}

/** A teammate's session here (policy 5.41): a share (an import by hand, `name` its share ID), or
 * a copy a team fetch brought for a commit (`fetched`, `name` its session ID, or recorder/session
 * when two recorders' sessions share one ID). `captureId` is the session ID inside, as recorded. */
export interface SharedSession { name: string; captureId: string; harness: string; startedAt: string; turns: number; project: string; sharedAt: string;
  fetched?: boolean; recorder?: string; store: SessionStore }

/** How a read names what it opened when that is not this project's own session: `as` is what its
 * continue requests send (a share ID, say), so paging stays on it; `lines` go under the glance header. */
export interface CopyNote { as: string; lines: string[] }

/** Finds the store that holds a session, for evidence: by its ID and, when a commit record names
 * it, the recorder that made it, so two recorders' sessions under one ID are never mixed (policy 5.41). */
export type Lookup = (id: string, recorder?: string) => SessionStore | undefined;

/** A lookup for the sessions one commit record names: each with the recorder the record gives it. */
export function forRecord(lookup: Lookup, record: { recorder?: string; sessions: { id: string; recorder?: string }[] }): (id: string) => SessionStore | undefined {
  return id => lookup(id, record.sessions.find(s => s.id === id)?.recorder ?? record.recorder);
}

/** What reading needs from a place sessions are kept: this project's own recordings, or a
 * shared copy imported read-only. The ledger, views and stats read through this alone.
 */
export interface SessionStore {
  readonly dataDir: string;
  readonly database: LedgerDatabase;
  get(id: string): Ledger;
  /** Present only for a shared copy. */
  readonly shared?: SharedInfo;
}
