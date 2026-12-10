import type { LedgerRecord, Manifest } from '../core/schema.js';
import { hash } from '../storage/ledger.js';
import { redactSecrets } from '../share/secrets.js';
import type { Exported } from '../share/share.js';
import { FolderFiles, TRANSCRIPT, type SessionFiles } from '../storage/session-files.js';

/** A pushed session is one log that only grows (design policy 10.12, 11.11): a chain of
 * segments, each holding what the session added since the one before. A segment names the
 * hash of the segment before it, as a git commit names its parent, so the hash of the last
 * segment names exactly one set of bytes: the state "up to here", which never changes.
 * Joining a chain gives what a share file holds today (`exportCapture`), so a share file is
 * all segments up to a marker. Bump this when a segment's layout changes.
 */
export const SEGMENT_FORMAT = 1;

/** Whose session: the recorder (the data folder that recorded it, 5.41) and its session ID. */
export interface SessionKey { recorder?: string; captureId: string }

/** Bytes as text: UTF-8 when they are, base64 otherwise, as a share file writes them. */
export interface Piece { encoding: 'utf8' | 'base64'; content: string }

export interface Segment {
  kind: 'wisdom-segment';
  format: number;
  session: SessionKey;
  /** The hash of the segment before this one; null for the first. */
  previous: string | null;
  /** The recorder's read version this segment was cut at; meaningful only where it was recorded. */
  version?: number;
  /** The session's manifest as it was when this segment was cut (its status and end move). */
  manifest: Manifest;
  /** The records added since the segment before, in seq order, as stored. */
  records: LedgerRecord[];
  /** The harness transcript's bytes added since, starting where the joined copy ends. */
  transcript?: { offset: number } & Piece;
  /** Payload files the records point to that no earlier segment carried, by their hash. */
  payloads: ({ ref: string } & Piece)[];
  /** Subagent transcripts: every file's name now (their order), and the bytes that changed.
   * A piece at offset 0 starts the file again; any other offset adds to its end. */
  subagents: { files: string[]; pieces: ({ path: string; offset: number } & Piece)[] };
}

/** What a session holds now, to cut the next segment from. */
export interface SessionSource {
  session: SessionKey;
  version?: number;
  manifest: Manifest;
  /** Every record so far, in seq order. */
  records: LedgerRecord[];
  /** The subagent files there are, as `subagents/<name>`. */
  subagents: string[];
  /** A file of the session's folder (`payloads/<ref>`, `native-session.jsonl`, `subagents/<name>`), or undefined. */
  read(file: string): Buffer | undefined;
}

/** How far a chain goes: what the next segment starts after. */
export interface LogState {
  session: SessionKey;
  /** The last segment's hash; null before the first. */
  head: string | null;
  seq: number;
  /** Bytes of the transcript the chain holds. */
  transcript: number;
  /** Turns the chain holds (top-level inputs). */
  turns: number;
  payloads: Set<string>;
  subagents: Map<string, { length: number; sha256: string }>;
}

export interface Cut { segment: Segment; text: string; hash: string; state: LogState }

export const startState = (session: SessionKey): LogState =>
  ({ session, head: null, seq: 0, transcript: 0, turns: 0, payloads: new Set(), subagents: new Map() });

const isTurn = (record: LedgerRecord) => record.type === 'input' && !record.agentId;

export function piece(bytes: Buffer): Piece {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? { encoding: 'utf8', content: text } : { encoding: 'base64', content: bytes.toString('base64') };
}

export const bytesOf = (piece: Piece): Buffer => Buffer.from(piece.content, piece.encoding);

export function encodeSegment(segment: Segment): { text: string; hash: string } {
  const text = JSON.stringify(segment);
  return { text, hash: hash(text) };
}

export function decodeSegment(text: string): Segment {
  const segment = JSON.parse(text) as Segment;
  if (segment?.kind !== 'wisdom-segment') throw new Error('Not a Wisdom session segment.');
  if (segment.format !== SEGMENT_FORMAT) throw new Error(`A segment in format ${segment.format}; this Wisdom reads format ${SEGMENT_FORMAT}.`);
  return segment;
}

/** The seq each turn ends at: the record before the next turn's input, and the last record.
 * Records before the first input go with the first turn. */
export function turnEnds(records: LedgerRecord[]): number[] {
  const ends: number[] = [];
  let open = false;
  records.forEach((record, index) => {
    if (!isTurn(record)) return;
    if (open) ends.push(records[index - 1]!.seq);
    open = true;
  });
  if (records.length) ends.push(records.at(-1)!.seq);
  return ends;
}

/** The next segment: what the session added after `state`, up to the record `upto` (all by
 * default). Undefined when nothing was added. Subagent files are taken as they are now: the
 * recording keeps one copy each, not their earlier states. */
export function cutSegment(source: SessionSource, state: LogState, upto = Infinity): Cut | undefined {
  if (source.session.captureId !== state.session.captureId) throw new Error('This segment belongs to another session.');
  const records = source.records.filter(record => record.seq > state.seq && record.seq <= upto);
  const next: LogState = { ...state, payloads: new Set(state.payloads), subagents: new Map(state.subagents) };

  let transcript: Segment['transcript'];
  const end = Math.max(state.transcript, ...records.map(record => (record.sourceOffset ?? 0) + (record.sourceLength ?? 0)));
  if (end > state.transcript) {
    const bytes = source.read(TRANSCRIPT)?.subarray(state.transcript, end);
    if (!bytes || bytes.length !== end - state.transcript) throw new Error(`The transcript copy of ${source.session.captureId} is shorter than its records say (${end} bytes).`);
    transcript = { offset: state.transcript, ...piece(bytes) };
    next.transcript = end;
  }

  const payloads: Segment['payloads'] = [];
  for (const ref of records.flatMap(record => [record.dataRef, record.patchRef])) {
    if (!ref || next.payloads.has(ref)) continue;
    const bytes = source.read(`payloads/${ref}`);
    if (!bytes) continue;
    payloads.push({ ref, ...piece(bytes) });
    next.payloads.add(ref);
  }

  const pieces: Segment['subagents']['pieces'] = [];
  for (const file of source.subagents) {
    const bytes = source.read(file);
    if (!bytes) continue;
    const before = next.subagents.get(file);
    const whole = hash(bytes);
    if (before?.length === bytes.length && before.sha256 === whole) continue;
    const grows = before && bytes.length > before.length && hash(bytes.subarray(0, before.length)) === before.sha256;
    pieces.push({ path: file, offset: grows ? before!.length : 0, ...piece(grows ? bytes.subarray(before!.length) : bytes) });
    next.subagents.set(file, { length: bytes.length, sha256: whole });
  }

  if (!records.length && !transcript && !pieces.length) return undefined;
  next.seq = records.at(-1)?.seq ?? state.seq;
  next.turns = state.turns + records.filter(isTurn).length;
  const segment: Segment = { kind: 'wisdom-segment', format: SEGMENT_FORMAT, session: source.session, previous: state.head,
    ...(source.version === undefined ? {} : { version: source.version }), manifest: source.manifest, records,
    ...(transcript ? { transcript } : {}), payloads, subagents: { files: [...source.subagents], pieces } };
  const { text, hash: id } = encodeSegment(segment);
  next.head = id;
  return { segment, text, hash: id, state: next };
}

/** A session as the daemon's export view gives it, its files read where they are kept (its
 * folder by default). */
export function sourceFromExport(exported: Exported, recorder?: string, files: SessionFiles = new FolderFiles(exported.dir)): SessionSource {
  const { manifest, records, readVersion } = exported;
  return { session: { ...(recorder ? { recorder } : {}), captureId: manifest.captureId }, version: readVersion, manifest, records,
    subagents: files.subagents(), read: file => files.has(file) ? files.read(file) : undefined };
}

/** Put a joined log's files into a session being built (a clone, an import, a log brought from
 * the team): the writer side of the seam. Its records go to the session's database apart. */
export function writeJoined(joined: JoinedSession, files: SessionFiles): void {
  for (const file of joined.files) files.write(file.path, file.bytes);
}

/** A chain joined: what `exportCapture` gives for the session at the last segment taken. */
export interface JoinedSession {
  session: SessionKey;
  head: string;
  version?: number;
  manifest: Manifest;
  records: LedgerRecord[];
  /** The files a share holds, in a share's order: payloads as the records first name them,
   * the transcript, then the subagents. */
  files: { path: string; bytes: Buffer }[];
  nativeBytes: number;
  turns: number;
}

/** Join a chain, checking every link, up to the segment `upto` names (the whole chain by
 * default). A segment changed by one byte no longer has the hash its successor names. */
export function joinSegments(texts: string[], upto?: string): JoinedSession {
  if (!texts.length) throw new Error('A session log needs at least one segment.');
  let head: string | null = null;
  let session: SessionKey | undefined;
  let last: Segment | undefined;
  const records: LedgerRecord[] = [];
  const transcript: Buffer[] = [];
  let length = 0;
  const payloads = new Map<string, Buffer>();
  const subagents = new Map<string, Buffer>();
  let reached = false;
  for (const text of texts) {
    const segment = decodeSegment(text);
    if (segment.previous !== head) throw new Error(head === null ? 'The first segment names a segment before it.' : 'The chain is broken: a segment does not follow the one before it.');
    if (session && (segment.session.captureId !== session.captureId || segment.session.recorder !== session.recorder)) throw new Error('A segment of another session is in this chain.');
    session ??= segment.session;
    for (const record of segment.records) {
      if (records.length && record.seq <= records.at(-1)!.seq) throw new Error(`Record ${record.seq} comes after record ${records.at(-1)!.seq} in this chain.`);
      records.push(record);
    }
    if (segment.transcript) {
      if (segment.transcript.offset !== length) throw new Error(`A transcript piece starts at byte ${segment.transcript.offset}; the chain holds ${length}.`);
      const bytes = bytesOf(segment.transcript);
      transcript.push(bytes); length += bytes.length;
    }
    for (const payload of segment.payloads) payloads.set(payload.ref, bytesOf(payload));
    for (const part of segment.subagents.pieces) {
      const bytes = bytesOf(part);
      const before = subagents.get(part.path);
      if (part.offset === 0) subagents.set(part.path, bytes);
      else if (before?.length === part.offset) subagents.set(part.path, Buffer.concat([before, bytes]));
      else throw new Error(`A piece of ${part.path} starts at byte ${part.offset}; the chain holds ${before?.length ?? 0}.`);
    }
    // The hash of the text as sent: the bytes are what is checked, not a re-encoding of them.
    head = hash(text);
    last = segment;
    if (upto && head === upto) { reached = true; break; }
  }
  if (upto && !reached) throw new Error(`No segment ${upto.slice(0, 12)} in this chain.`);
  const nativeBytes = Math.max(0, ...records.map(record => (record.sourceOffset ?? 0) + (record.sourceLength ?? 0)));
  const refs = [...new Set(records.flatMap(record => [record.dataRef, record.patchRef]).filter((ref): ref is string => !!ref))];
  const files = [
    ...refs.filter(ref => payloads.has(ref)).map(ref => ({ path: `payloads/${ref}`, bytes: payloads.get(ref)! })),
    ...(nativeBytes ? [{ path: TRANSCRIPT, bytes: Buffer.concat(transcript).subarray(0, nativeBytes) }] : []),
    ...last!.subagents.files.filter(file => subagents.has(file)).map(file => ({ path: file, bytes: subagents.get(file)! })),
  ];
  return { session: session!, head: head!, ...(last!.version === undefined ? {} : { version: last!.version }), manifest: last!.manifest,
    records, files, nativeBytes, turns: records.filter(isTurn).length };
}

/** Redaction one segment at a time (5.4, 10.16): each segment passes the share's secret
 * check before it is sent, so a log is redacted as it grows. A redacted line can be longer or
 * shorter, and records point at their transcript line by byte, so the redactor keeps every
 * changed line's difference and points each record, in this segment or a later one, at
 * where its line now starts. The redacted segments form their own chain, the one that is
 * sent. Joined, they equal the whole session redacted at once by `writeShare`.
 */
export class Redactor {
  /** Original start of each line whose redacted length differs, and by how much. */
  private shifts = new Map<number, number>();
  /** Each subagent file's length in the redacted chain, where its next piece starts. */
  private subagentLengths = new Map<string, number>();
  private head: string | null = null;

  constructor(private readonly values: Map<string, string>) {}

  private moved(offset: number): number {
    let shift = 0;
    for (const [start, delta] of this.shifts) if (start < offset) shift += delta;
    return offset + shift;
  }

  segment(original: Segment): { segment: Segment; text: string; hash: string } {
    const values = this.values;
    let transcript = original.transcript;
    if (values.size && transcript?.encoding === 'utf8') {
      const offset = this.moved(transcript.offset);
      let from = transcript.offset, content = '';
      for (const line of transcript.content.split(/(?<=\n)/)) {
        const after = redactSecrets(line, values);
        const delta = Buffer.byteLength(after) - Buffer.byteLength(line);
        if (delta) this.shifts.set(from, delta);
        from += Buffer.byteLength(line); content += after;
      }
      transcript = { offset, encoding: 'utf8', content };
    } else if (transcript) transcript = { ...transcript, offset: this.moved(transcript.offset) };
    const text = (p: Piece): Piece => values.size && p.encoding === 'utf8' ? { encoding: 'utf8', content: redactSecrets(p.content, values) } : p;
    const records = original.records.map(record => {
      if (!values.size) return record;
      const redacted: LedgerRecord = JSON.parse(redactSecrets(JSON.stringify(record), values));
      if (record.sourceOffset !== undefined && record.sourceLength !== undefined) {
        redacted.sourceOffset = this.moved(record.sourceOffset);
        redacted.sourceLength = record.sourceLength + (this.shifts.get(record.sourceOffset) ?? 0);
      }
      return redacted;
    });
    const pieces = original.subagents.pieces.map(p => {
      const redacted = text(p);
      const offset = p.offset === 0 ? 0 : this.subagentLengths.get(p.path) ?? p.offset;
      this.subagentLengths.set(p.path, offset + bytesOf(redacted).length);
      return { path: p.path, offset, ...redacted };
    });
    const segment: Segment = { ...original, previous: this.head, records, ...(transcript ? { transcript } : {}),
      payloads: original.payloads.map(p => ({ ref: p.ref, ...text(p) })),
      subagents: { files: original.subagents.files, pieces } };
    const encoded = encodeSegment(segment);
    this.head = encoded.hash;
    return { segment, ...encoded };
  }
}
