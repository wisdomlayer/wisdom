/** `@wisdomlayer/wisdom/read`: another program reads a session from its share file, with the text
 * `wisdom glance` and `wisdom open` print. The share file and what this file exports are the whole
 * contract (docs/library.md): how Wisdom stores sessions stays private and may change. Nothing here
 * writes to disk, starts the daemon or uses the network (test/modules.test.ts, test/library.test.ts). */
import { ledger } from './read/discovery.js';
import { givenCommit } from './read/given.js';
import { names } from './read/names.js';
import { BUILT_IN } from './read-filters/builtin/index.js';
import { FILTER_NAME, type Filter } from './read-filters/types.js';
import { checkShare, fillDatabase, parseShare } from './share/sharefile.js';
import { LedgerDatabase } from './storage/database.js';
import { Ledger } from './storage/ledger.js';
import { MemoryFiles } from './storage/session-files.js';
import type { SessionStore } from './storage/store.js';

export interface OpenOptions {
  /** What the replies call this session where they say how to go on reading: the name your program
   * takes for it. Its session ID when left out. */
  name?: string;
  /** Which session, by its ID, when the file holds several. */
  session?: string;
}

/** A session held in memory until `close()`. */
export interface OpenedSession {
  readonly name: string;
  /** Its session ID, as recorded. */
  readonly id: string;
  /** The agent that ran it: claude-code, codex or pi. */
  readonly harness: string;
  /** Lets go of the memory. Reading it afterwards is an error; closing twice is not. */
  close(): void;
}

/** Exactly one of `glance` and `open`, as in the `ledger` tool. */
export interface ReadRequest {
  /** The shape of the session, and one entry per turn. */
  glance?: true;
  /** A position from a glance: t3, t3/c2, a1, outside. */
  open?: string;
  /** Taken so a reply's own continue request can be sent back as it is; it must name this session. */
  capture?: string;
  /** With `open`: names of filters to run, from those the program passed to `answer`. */
  filter?: string[];
  /** With `open`: every item whole, with no filter. */
  raw?: true;
  /** Continue a long reply from this line, as its last line says. */
  from?: number;
  /** The version a reply stated. */
  at?: number;
}

export interface ReadBody { readonly text: string }

/** One item of a turn, as a filter sees it. It cannot be edited: return a changed copy. */
export interface ReadItem {
  readonly id: string;
  readonly kind: 'request' | 'response' | 'thinking' | 'toolCall' | 'change' | 'subagent' | 'internal' | 'gap' | 'usage';
  /** When it was recorded. */
  readonly at: string;
  /** A tool call's tool, and how it ended: ok, error, recorded (it ran; its result says no more) or pending. */
  readonly name?: string;
  readonly status?: string;
  /** A changed file. */
  readonly path?: string;
  /** The bodies, the only parts a filter may change: a reply's or thinking's text, a call's input
   * and output, a change's patch. */
  readonly text?: ReadBody;
  readonly input?: ReadBody;
  readonly output?: ReadBody;
  readonly patch?: ReadBody;
}

/** Makes one kind of item cheaper to read. What it changes is labelled in the reply with `left`. */
export interface ReadFilter {
  /** Lowercase words joined by hyphens. */
  readonly name: string;
  applies(item: ReadItem): boolean;
  /** The item to show instead, and what was left out, in words ("212 passing test lines"); an
   * empty `left` shows the item as it was. */
  filter(item: ReadItem, context: { items: readonly ReadItem[] }): { item: ReadItem; left: string };
}

/** The filters shipped with Wisdom, to pass to `answer`. */
export const builtInFilters: readonly ReadFilter[] = BUILT_IN as readonly unknown[] as readonly ReadFilter[];

export interface AnswerOptions {
  /** The filters a request may name. None runs unless the request asks for it, and no other can:
   * the library looks for none by itself. */
  filters?: readonly ReadFilter[];
}

const stores = new WeakMap<OpenedSession, SessionStore>();

/** Turns a share file's bytes into a session to read. This is the slow step, and it does not let
 * other work in between: do it once, then answer many requests. Throws when the file is damaged,
 * incomplete, of a format this version does not read, or not a share file. */
export function openSession(share: Uint8Array, options: OpenOptions = {}): OpenedSession {
  const what = options.name ?? 'The share file';
  const file = parseShare(share, what);
  checkShare(file, what);
  const ids = file.manifests.map(m => m.captureId);
  if (options.session === undefined && ids.length !== 1) throw new Error(`${what} holds ${ids.length} sessions; name one: ${ids.join(', ')}`);
  const manifest = options.session === undefined ? file.manifests[0] : file.manifests.find(m => m.captureId === options.session);
  if (!manifest) throw new Error(`${what} does not hold session ${options.session}.`);
  const id = manifest.captureId;

  const database = new LedgerDatabase(':memory:');
  let found: Ledger;
  try {
    // Every session's records, so versions are numbered as an import of the same file numbers them.
    fillDatabase(database, file, new Set(ids));
    const files = new MemoryFiles();
    for (const { captureId, path, encoding, content } of file.files) if (captureId === id) files.write(path, Buffer.from(content, encoding));
    found = new Ledger('', manifest, database, false, files);
  } catch (error) { database.close(); throw error; }
  const { header } = file;
  const store: SessionStore = {
    dataDir: '', database,
    get(wanted) { if (wanted !== id) throw new Error(`No shared session has the ID ${wanted}.`); return found; },
    shared: { shareId: '', project: header.sessions.find(s => s.captureId === id)?.project ?? 'unknown', sharedAt: header.createdAt, importedAt: header.createdAt,
      redactions: header.redactions.length, patchesEdited: header.patchesEdited.filter(p => p.captureId === id).map(p => p.path ?? '').filter(Boolean) },
  };
  const session: OpenedSession = {
    name: options.name ?? id, id, harness: manifest.harness,
    close() { if (stores.delete(session)) database.close(); },
  };
  stores.set(session, store);
  return session;
}

/** The text `wisdom glance <session>` or `wisdom open <position>` prints for it. Throws, with a
 * message to show as it is, for a request that is not valid or a position that is not there. */
export async function answer(session: OpenedSession, request: ReadRequest, options: AnswerOptions = {}): Promise<string> {
  const store = stores.get(session);
  if (!store) throw new Error(`Session ${session.name} is closed.`);
  const { capture, ...asked } = request;
  if (capture !== undefined && capture !== session.name && !names(session.id, capture)) throw new Error(`This is session ${session.name}, not "${capture}".`);
  for (const other of ['commit', 'search', 'file', 'since']) if (other in asked) throw new Error(`${other} is not a read of one session: send glance or open${other === 'commit' ? ', or use answerCommit' : ''}.`);
  return ledger(store, { ...asked, capture: session.id }, [], undefined, { as: session.name, lines: [] },
    { filters: chosen(request.filter, options.filters ?? []), notes: [], asked: request.filter ?? [] });
}

/** A stored record or link, as it was sent: its JSON, as text, bytes or already read. */
export type CommitJson = string | Uint8Array | object;
type Maybe<T> = T | undefined | Promise<T | undefined>;

/** What your program holds about commits. Each function gets a full commit hash and gives
 * undefined for what it does not have. */
export interface CommitSource {
  /** A commit's record (record.json), asked for the commit and those its links lead to. */
  record(commit: string): Maybe<CommitJson>;
  /** A commit's link (link.json): the commits a rewritten one came from. */
  link?(commit: string): Maybe<CommitJson>;
  /** A session a record cites, opened, to check that it still holds the steps cited. The program
   * closes it. Steps of a session not given here are counted as not checked. */
  session?(id: string, recorder?: string): Maybe<OpenedSession>;
}

export interface CommitRequest {
  glance?: true;
  /** The full hash: there is no repository here to look a short one or a branch up in. */
  commit: string;
  /** Continue a long reply from this line, as its last line says. */
  from?: number;
}

/** The text of `wisdom glance --commit`, from the commit's record and links, with no git repository.
 * It works nothing out itself: with no record it says so, and what only the repository could tell
 * is said to be not known. */
export async function answerCommit(request: CommitRequest, source: CommitSource): Promise<string> {
  const { glance, commit, from, ...other } = request;
  if (Object.keys(other).length) throw new Error(`${Object.keys(other).join(', ')} does not go with commit: send { glance: true, commit }.`);
  if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error(`commit needs the full commit hash, not ${JSON.stringify(commit)}.`);
  if (from !== undefined && !(Number.isInteger(from) && from >= 1)) throw new Error('from needs a line number, as the last line of a reply says.');
  return givenCommit(commit, {
    record: sha => source.record(sha),
    link: sha => source.link?.(sha),
    session: async (id, recorder) => {
      const session = await source.session?.(id, recorder);
      if (!session) return undefined;
      const store = stores.get(session);
      if (!store) throw new Error(`Session ${session.name} is closed.`);
      if (session.id !== id) throw new Error(`Session ${id} was asked for, and ${session.id} given.`);
      return { store, name: session.name };
    },
  }, from);
}

/** The filters a request names, in its order, out of the ones the program allows. */
function chosen(asked: unknown, allowed: readonly ReadFilter[]): Filter[] {
  const byName = new Map<string, ReadFilter>();
  for (const filter of allowed) {
    if (!FILTER_NAME.test(filter?.name) || typeof filter.applies !== 'function' || typeof filter.filter !== 'function') throw new Error(`Not a filter: ${JSON.stringify(filter?.name)}. It needs a name (lowercase words joined by hyphens), applies and filter.`);
    if (byName.has(filter.name)) throw new Error(`Two filters are named ${filter.name}.`);
    byName.set(filter.name, filter);
  }
  if (!Array.isArray(asked)) return []; // None, or a mistake the read itself refuses.
  return [...new Set(asked)].map(name => {
    const filter = byName.get(name);
    if (!filter) throw new Error(`No filter is named ${name} here. ${byName.size ? `There is: ${[...byName.keys()].join(', ')}.` : 'None is allowed.'}`);
    return filter as unknown as Filter;
  });
}
