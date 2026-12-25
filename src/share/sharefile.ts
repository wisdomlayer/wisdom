/** The share file's format, read back: from a file (wisdom import, a team fetch) or from bytes
 * another program holds (library.ts). One reader and one set of checks for both. */
import fs from 'node:fs';
import zlib from 'node:zlib';
import type { LedgerRecord, Manifest } from '../core/schema.js';
import type { LedgerDatabase } from '../storage/database.js';
import { hash } from '../storage/ledger.js';
import { SESSION_FILE } from '../storage/session-files.js';

/** A share file is gzipped JSON lines: a header, each session's manifest and records, its
 * evidence files, and an end line. Plain records, not a database, so it can be read without
 * Wisdom and checked before it is sent. Bump this when the layout changes.
 */
export const SHARE_FORMAT = 1;

export interface ShareFile {
  header: { format: number; wisdomVersion: string; createdAt: string; sessions: { captureId: string; harness: string; project: string }[];
    redactions: { kind: string; places: string[] }[]; keptFindings: number; patchesEdited: { captureId: string; path?: string }[] };
  manifests: Manifest[];
  records: { captureId: string; record: LedgerRecord }[];
  files: { captureId: string; path: string; encoding: 'utf8' | 'base64'; content: string }[];
}

// A shared file names its own sessions and files. Anything outside these shapes could write
// outside the store's folder, so it is refused.
const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Read a share file back, checking its format, every file's checksum, and that nothing
 * is missing from the end. Checksums catch damage, not deliberate edits.
 */
export function readShare(file: string): ShareFile { return parseShare(fs.readFileSync(file), file); }

/** The same from its bytes; `file` is what an error calls it. */
export function parseShare(bytes: Uint8Array, file: string): ShareFile {
  const lines = zlib.gunzipSync(bytes).toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const [header, ...rest] = lines;
  if (header?.kind !== 'wisdom-share') throw new Error(`${file} is not a Wisdom share file.`);
  if (header.format !== SHARE_FORMAT) throw new Error(`${file} uses share format ${header.format}; this Wisdom reads format ${SHARE_FORMAT}.`);
  const end = rest.pop();
  if (end?.kind !== 'end' || end.lines !== lines.length - 1) throw new Error(`${file} is incomplete.`);
  const result: ShareFile = { header, manifests: [], records: [], files: [] };
  for (const line of rest) {
    if (line.kind === 'session') result.manifests.push(line.manifest);
    else if (line.kind === 'record') result.records.push({ captureId: line.captureId, record: line.record });
    else if (line.kind === 'file') {
      if (hash(line.encoding === 'utf8' ? line.content : Buffer.from(line.content, 'base64')) !== line.sha256) throw new Error(`${file} is damaged: ${line.path} does not match its checksum.`);
      result.files.push({ captureId: line.captureId, path: line.path, encoding: line.encoding, content: line.content });
    }
  }
  return result;
}

/** Before a share becomes a readable session: it names only sessions it describes, and only files a
 * session may hold. */
export function checkShare(share: ShareFile, file: string): void {
  const ids = new Set(share.manifests.map(manifest => manifest.captureId));
  for (const id of ids) if (!safeId.test(id)) throw new Error(`${file} names a session with an unsafe ID: ${JSON.stringify(id)}.`);
  for (const { captureId, path: name } of share.files) {
    if (!ids.has(captureId) || !SESSION_FILE.test(name)) throw new Error(`${file} holds a file Wisdom will not write: ${JSON.stringify(`${captureId}/${name}`)}.`);
  }
  if (share.records.some(({ captureId, record }) => !ids.has(captureId) || record.captureId !== captureId)) throw new Error(`${file} holds records for a session it does not describe.`);
}

/** The records of the sessions in `kept`, into an empty database, in the file's order. */
export function fillDatabase(database: LedgerDatabase, share: ShareFile, kept: ReadonlySet<string>): void {
  database.sql.exec('BEGIN');
  for (const manifest of share.manifests) if (kept.has(manifest.captureId)) database.saveManifest(manifest);
  for (const { captureId, record } of share.records) if (kept.has(captureId)) database.insert(record);
  database.sql.exec('COMMIT');
}
