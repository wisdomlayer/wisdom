import { DatabaseSync } from 'node:sqlite';

/** One turn as search sees it: the words in it, and what its result line says. */
export interface SearchTurn {
  position: string; at: string; label: string; facts: string;
  input: string; reply: string; commands: string; files: string[];
  /** Still going at this version, by its records alone: the last turn, not reported finished, a call without its result. */
  unfinished: boolean;
}
/** A session to search. `stamp` changes whenever what can be read of it does. */
export interface SearchSession { id: string; stamp: string; turns: () => SearchTurn[] }
export interface SearchQuery { phrases: string[]; file?: string; since?: string }
export interface SearchHit { row: number; session: string; position: string; at: string; label: string; facts: string; input: string; unfinished: boolean;
  /** The words that found it best, and whether the turn holds all of them. Absent without words. */
  match?: { query: string; all: boolean } }

const columns = ['input', 'reply', 'commands', 'files'] as const;
/** Words that say nothing about the subject, so a typed question still finds its turns. */
const stop = new Set(('a an and are as at be but by can did do does for from had has have how i if in is it its me my of on or our '
  + 'so that the their them then there they this to us was we were what when where which who why will with you your').split(' '));
/** Reciprocal rank fusion's usual constant: a low rank in one phrasing cannot outweigh a high rank in another. */
const RRF = 60;
/** A session's turns past this many go after every other session's, so one session never fills the first page. */
const PER_SESSION = 3;

/** Full-text search over turns, in memory: built from the recordings, never stored, so no body
 * has a second copy on disk. A deletion takes its session out at once (`keep`).
 * ponytail: every start reads every session again, one at a time in the background (`warm`);
 * keep the index in a file of its own beside the ledger if that is ever felt.
 */
export class SearchIndex {
  private sql = new DatabaseSync(':memory:');
  private stamps = new Map<string, string>();
  /** Sessions that could not be read, and why. Read again when they change. */
  readonly failed = new Map<string, string>();

  constructor() {
    this.sql.exec(`PRAGMA secure_delete=ON;
      CREATE TABLE turns (row INTEGER PRIMARY KEY, session TEXT, position TEXT, at TEXT, label TEXT, facts TEXT, input TEXT, files TEXT, unfinished INTEGER);
      CREATE INDEX turns_session ON turns(session);
      CREATE VIRTUAL TABLE words USING fts5(${columns.join(', ')}, tokenize='porter unicode61');
      -- Without this, FTS5 keeps a deleted turn's words in its index until it next merges.
      INSERT INTO words(words, rank) VALUES('secure-delete', 1);`);
  }

  /** Bring the index to exactly these sessions, reading only those that changed. One that `from`
   * already holds at the same stamp is copied instead of read. */
  sync(sessions: SearchSession[], from?: SearchIndex): void {
    this.keep(new Set(sessions.map(s => s.id)));
    const changed = sessions.filter(s => this.stamps.get(s.id) !== s.stamp)
      .map(s => from?.stamps.get(s.id) === s.stamp ? { ...s, read: from.turns(s.id), failed: from.failed.get(s.id) } : read(s));
    if (changed.length) this.write([], changed);
  }

  /** Drop every session not named. */
  keep(ids: Set<string>): void {
    const gone = [...this.stamps.keys()].filter(id => !ids.has(id));
    if (gone.length) this.write(gone, []);
  }

  private turns(session: string): SearchTurn[] {
    return (this.sql.prepare(`SELECT t.position, t.at, t.label, t.facts, t.unfinished, ${columns.map(c => `w.${c}`).join(', ')}
      FROM turns t JOIN words w ON w.rowid=t.row WHERE t.session=? ORDER BY t.row`).all(session) as any[])
      .map(t => ({ ...t, files: t.files ? t.files.split('\n') : [], unfinished: !!t.unfinished }));
  }

  /** Read one session not indexed yet, so a first search need not read them all. False when none is left. */
  warm(sessions: SearchSession[]): boolean {
    const next = sessions.find(s => !this.stamps.has(s.id));
    if (next) this.write([], [read(next)]);
    return !!next;
  }

  private write(gone: string[], changed: Read[]): void {
    this.sql.exec('BEGIN');
    try {
      for (const id of [...gone, ...changed.map(s => s.id)]) {
        this.sql.prepare('DELETE FROM words WHERE rowid IN (SELECT row FROM turns WHERE session=?)').run(id);
        this.sql.prepare('DELETE FROM turns WHERE session=?').run(id);
      }
      const turn = this.sql.prepare('INSERT INTO turns(session,position,at,label,facts,input,files,unfinished) VALUES(?,?,?,?,?,?,?,?)');
      const words = this.sql.prepare(`INSERT INTO words(rowid,${columns.join(',')}) VALUES(?,?,?,?,?)`);
      for (const s of changed) for (const t of s.read) {
        const { lastInsertRowid } = turn.run(s.id, t.position, t.at, t.label, t.facts, t.input, t.files.map(normal).join('\n'), Number(t.unfinished));
        words.run(lastInsertRowid, t.input, t.reply, t.commands, t.files.join('\n'));
      }
      this.sql.exec('COMMIT');
    } catch (error) { this.sql.exec('ROLLBACK'); throw error; }
    for (const id of gone) { this.stamps.delete(id); this.failed.delete(id); }
    for (const s of changed) {
      this.stamps.set(s.id, s.stamp);
      if (s.failed === undefined) this.failed.delete(s.id); else this.failed.set(s.id, s.failed);
    }
  }

  /** Every turn that matches, best first; a turn not finished goes last, since the one asking holds
   * the words it asks with. For each phrase, turns with all its words come before
   * turns with some of them; the phrases' rankings are then merged. No words: newest first.
   */
  find({ phrases, file, since }: SearchQuery): SearchHit[] {
    const keep = this.sql.prepare(`SELECT row, session, position, at, label, facts, input, unfinished FROM turns
      WHERE (? IS NULL OR instr(files, ?) > 0) AND (? IS NULL OR at >= ?)`);
    const path = file === undefined ? null : normal(file);
    const turns = new Map((keep.all(path, path, since ?? null, since ?? null) as any[]).map(t => [Number(t.row), { ...t, unfinished: !!t.unfinished } as SearchHit]));
    const order = (a: SearchHit, b: SearchHit) => b.at.localeCompare(a.at) || a.session.localeCompare(b.session) || a.position.localeCompare(b.position);
    if (!phrases.length) return [...turns.values()].sort(order);
    const scores = new Map<number, { score: number; rank: number; match: { query: string; all: boolean } }>();
    for (const phrase of phrases) {
      const words = terms(phrase);
      if (!words.length) continue;
      // Every word, then any of them: a turn found by the first is not ranked again by the second.
      const ranked = new Map<number, { query: string; all: boolean }>();
      for (const [joined, all] of words.length > 1 ? [[' AND ', true], [' OR ', false]] as const : [[' AND ', true]] as const) {
        const query = words.join(joined);
        const found = this.sql.prepare('SELECT rowid AS row, bm25(words) AS score FROM words WHERE words MATCH ?').all(query)
          .map(r => ({ row: Number(r.row), score: Number(r.score) })).filter(r => turns.has(r.row));
        // Equal scores are ordered by the turn itself, never by when it was indexed.
        found.sort((a, b) => a.score - b.score || order(turns.get(a.row)!, turns.get(b.row)!));
        for (const { row } of found) if (!ranked.has(row)) ranked.set(row, { query, all });
      }
      let rank = 0;
      for (const [row, match] of ranked) {
        rank++;
        const known = scores.get(row);
        scores.set(row, { score: (known?.score ?? 0) + 1 / (RRF + rank),
          ...(known && known.rank <= rank ? { rank: known.rank, match: known.match } : { rank, match }) });
      }
    }
    const best = [...scores].sort(([a, x], [b, y]) => y.score - x.score || order(turns.get(a)!, turns.get(b)!))
      .map(([row, { match }]) => ({ ...turns.get(row)!, match }));
    const seen = new Map<string, number>();
    const first: SearchHit[] = [], rest: SearchHit[] = [], unfinished: SearchHit[] = [];
    for (const hit of best) {
      if (hit.unfinished) { unfinished.push(hit); continue; }
      const n = (seen.get(hit.session) ?? 0) + 1;
      seen.set(hit.session, n);
      (n <= PER_SESSION ? first : rest).push(hit);
    }
    return [...first, ...rest, ...unfinished];
  }

  /** The part of the turn that holds the words, and whose it is. */
  snippet(hit: SearchHit): { from: typeof columns[number]; text: string } | undefined {
    if (!hit.match) return undefined;
    const cut = (column: number) => `snippet(words, ${column}, '', '', '…', 24)`;
    // A bigint: node:sqlite binds a number as REAL, and FTS5 ignores a rowid compared with one.
    const row = this.sql.prepare(`SELECT ${cut(-1)} AS best, ${columns.map((name, i) => `${cut(i)} AS ${name}`).join(', ')} FROM words WHERE words MATCH ? AND rowid=?`).get(hit.match.query, BigInt(hit.row));
    if (!row) return undefined;
    const from = columns.find(name => row[name] === row.best) ?? 'reply';
    return { from, text: String(row.best).replace(/\s+/g, ' ').trim() };
  }
}

type Read = SearchSession & { read: SearchTurn[]; failed?: string };

/** One session that cannot be read never stops the others from being searched. */
function read(session: SearchSession): Read {
  try { return { ...session, read: session.turns() }; }
  catch (error) { return { ...session, read: [], failed: error instanceof Error ? error.message : String(error) }; }
}

const normal = (file: string) => file.replace(/\\/g, '/').toLowerCase();

/** A phrase's words, each quoted so nothing in it is read as search syntax. A word with
 * punctuation (`wisdom-team.yaml`) stays together: its parts must stand next to each other. */
function terms(phrase: string): string[] {
  const words = phrase.replace(/\0/g, ' ').split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
  const telling = words.filter(word => !stop.has(word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')));
  return [...new Set((telling.length ? telling : words).map(word => `"${word.replaceAll('"', ' ')}"`))];
}
