import fs from 'node:fs';
import path from 'node:path';

/** The files a session's folder may hold: payloads by their hash, the harness transcript's
 * byte copy, and subagent transcripts. A name of another shape could point outside the folder,
 * so writing one is refused. */
export const SESSION_FILE = /^(?:payloads\/[a-f0-9]{64}|native-session\.jsonl|subagents\/[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl)$/;
export const TRANSCRIPT = 'native-session.jsonl';

/** One session's evidence files, behind one interface (design policy 11.4's payload storage
 * row, step 9b): every reader of a session's payloads, transcript copy and subagent files reads
 * here, so where they are kept can change without the readers. The default is the session's
 * folder under `.wisdom/`. Recording still writes its own folder directly (`Ledger.payload`, the
 * transcript mirror, subagent copies): it is the folder adapter's other side, never a reader.
 * File names are relative to the session: `payloads/<sha256>`, `native-session.jsonl`,
 * `subagents/<name>`.
 */
export interface SessionFiles {
  /** Whether the session's files are there at all (records outlive a deleted folder). */
  exists(): boolean;
  has(file: string): boolean;
  /** In bytes; undefined when there is no such file. */
  size(file: string): number | undefined;
  /** A whole file; fails as reading a missing file does. */
  read(file: string): Buffer;
  /** `length` bytes from `offset` (a transcript line); bytes past the end read as zeros. */
  range(file: string, offset: number, length: number): Buffer;
  /** The subagent files there are, as `subagents/<name>`. */
  subagents(): string[];
  /** Put a file in a session being built (an import, a clone, a log joined). */
  write(file: string, bytes: Buffer): void;
}

/** A name inside the session, never a way out of it. */
function inside(file: string): string {
  const parts = file.split(/[\\/]/);
  if (!file || path.isAbsolute(file) || parts.some(part => part === '..' || part === '')) throw new Error(`Not a file of a session: ${JSON.stringify(file)}.`);
  return file;
}

/** Payloads read lately, by their path. A big turn is hundreds of small files, and opening one costs
 * some fifty times what asking for its size and time does, so each is opened once and then only
 * asked after. A file that is gone or changed is never answered from here. */
const PAYLOADS_KEPT = 32 * 1024 * 1024;
const PAYLOAD_KEPT = 4 * 1024 * 1024;
const payloads = new Map<string, { bytes: Buffer; time: number }>();
let payloadBytes = 0;

function dropPayload(file: string): void {
  payloadBytes -= payloads.get(file)?.bytes.length ?? 0;
  payloads.delete(file);
}

function readKept(file: string): Buffer {
  const now = fs.statSync(file, { throwIfNoEntry: false });
  const held = payloads.get(file);
  dropPayload(file);
  const bytes = held && now && held.time === now.mtimeMs && held.bytes.length === now.size ? held.bytes : fs.readFileSync(file);
  // Kept only when it is the file that was asked after, whole. Newest last, so the oldest go first.
  if (now && bytes.length === now.size && bytes.length <= PAYLOAD_KEPT) {
    payloads.set(file, { bytes, time: now.mtimeMs });
    payloadBytes += bytes.length;
    for (const oldest of payloads.keys()) { if (payloadBytes <= PAYLOADS_KEPT) break; dropPayload(oldest); }
  }
  return bytes;
}

/** After a deletion: what it took out must not stay in memory either. */
export function forgetPayloads(): void { payloads.clear(); payloadBytes = 0; }

/** What the memory holds, for the tests. */
export const keptPayloads = () => ({ files: [...payloads.keys()], bytes: payloadBytes, most: PAYLOADS_KEPT });

let openFiles: Map<string, number> | undefined;

/** Runs one read with each transcript it needs opened once, not once per line, and closed when the
 * read ends. The read must not wait for anything (no promise): an open file blocks a deletion on Windows. */
export function readingOnce<T>(read: () => T): T {
  if (openFiles) return read();
  openFiles = new Map();
  try { return read(); }
  finally {
    const files = openFiles;
    openFiles = undefined;
    for (const fd of files.values()) fs.closeSync(fd);
  }
}

/** A session's folder on this disk. */
export class FolderFiles implements SessionFiles {
  constructor(readonly dir: string) {}

  private at(file: string): string { return path.join(this.dir, inside(file)); }

  exists(): boolean { return fs.existsSync(this.dir); }

  has(file: string): boolean { return fs.existsSync(this.at(file)); }

  size(file: string): number | undefined { return fs.statSync(this.at(file), { throwIfNoEntry: false })?.size; }

  read(file: string): Buffer {
    return file.startsWith('payloads/') ? readKept(this.at(file)) : fs.readFileSync(this.at(file));
  }

  range(file: string, offset: number, length: number): Buffer {
    const at = this.at(file);
    const fd = openFiles?.get(at) ?? fs.openSync(at, 'r');
    openFiles?.set(at, fd);
    try {
      const bytes = Buffer.alloc(length);
      fs.readSync(fd, bytes, 0, bytes.length, offset);
      return bytes;
    } finally { if (!openFiles) fs.closeSync(fd); }
  }

  subagents(): string[] {
    const dir = path.join(this.dir, 'subagents');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => `subagents/${name}`) : [];
  }

  write(file: string, bytes: Buffer): void {
    if (!SESSION_FILE.test(file)) throw new Error(`Wisdom will not write ${JSON.stringify(file)} into a session.`);
    const out = this.at(file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, bytes);
  }
}

/** A session's files held in memory: tests, and the shape a store that is not a folder takes. */
export class MemoryFiles implements SessionFiles {
  readonly files = new Map<string, Buffer>();
  constructor(files: Record<string, Buffer | string> = {}) {
    for (const [name, bytes] of Object.entries(files)) this.files.set(inside(name), Buffer.from(bytes));
  }
  exists(): boolean { return true; }
  has(file: string): boolean { return this.files.has(inside(file)); }
  size(file: string): number | undefined { return this.files.get(inside(file))?.length; }
  read(file: string): Buffer {
    const bytes = this.files.get(inside(file));
    if (!bytes) throw Object.assign(new Error(`ENOENT: no such file, ${file}`), { code: 'ENOENT' });
    return bytes;
  }
  range(file: string, offset: number, length: number): Buffer {
    const bytes = Buffer.alloc(length);
    this.read(file).copy(bytes, 0, offset, offset + length);
    return bytes;
  }
  subagents(): string[] { return [...this.files.keys()].filter(name => name.startsWith('subagents/')); }
  write(file: string, bytes: Buffer): void {
    if (!SESSION_FILE.test(file)) throw new Error(`Wisdom will not write ${JSON.stringify(file)} into a session.`);
    this.files.set(file, Buffer.from(bytes));
  }
}
