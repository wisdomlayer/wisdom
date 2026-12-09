import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { SearchIndex } from '../src/read/search.js';
import { EvidenceReader } from '../src/storage/evidence.js';
import { ledger } from '../src/read/discovery.js';
import { ReadStore } from '../src/storage/readstore.js';
import { closeSession, observeSession, openSession } from './session.js';

/** Today here: since counts from local midnight. */
const day = (() => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; })();

async function project(run: (box: { root: string; workspace: string; daemon: Awaited<ReturnType<typeof startDaemon>>;
  turn: (session: string, input: string, reply: string, options?: { command?: string; file?: string; settle?: boolean; pending?: boolean }) => Promise<void>;
  open: (session: string) => Promise<void>; find: (request: object) => Promise<string>;
  send: (session: string, type: string, extra?: object) => Promise<unknown>; data: string }) => Promise<void>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-search-')));
  const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
  const daemon = await startDaemon(path.join(root, 'data'), 0);
  const c = daemon.connection;
  const send = (session: string, type: string, extra: object = {}) => observeSession(c, session, { observationId: randomUUID(), type, ...extra });
  try {
    await run({ root, workspace, daemon, send, data: path.join(root, 'data'),
      open: async session => { await openSession(c, { harness: 'claude-code', sessionId: session, workspaceRoot: workspace, source: null }); },
      find: async request => (await call(c, '/ledger', { glance: true, ...request })).text,
      turn: async (session, input, reply, { command, file, settle = true, pending = false } = {}) => {
        await send(session, 'input', { data: { text: input } });
        if (command || file) {
          const id = randomUUID();
          await send(session, 'tool_started', { toolCallId: id, toolName: 'Bash', data: { input: { command: command ?? 'edit' } } });
          if (file) { fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true }); fs.writeFileSync(path.join(workspace, file), randomUUID()); }
          if (!pending) await send(session, 'tool_finished', { toolCallId: id, toolName: 'Bash', isError: false, data: { content: 'zzoutput' } });
        }
        if (settle) await send(session, 'agent_settled', { data: { lastAssistantMessage: reply } });
      } });
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

const places = (text: string) => [...text.matchAll(/^(t\d+) in (\S+)  /gm)].map(m => `${m[2]} ${m[1]}`);

test('search finds turns across sessions by input, reply, command and changed file, and says where', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'fix the login screen', 'The token had expired.', { file: 'src/auth.ts' });
  await turn('aaaaaaaa-1', 'ship it', 'Published to the registry.', { command: 'npm publish --tag next' });
  await turn('bbbbbbbb-2', 'pick a colour for buttons', 'Blue it is.');
  const text = await find({ search: ['expired token'] });
  const version = /version (\d+)/.exec(text)![1];
  assert.equal(text.replace(/\d{4}-\d\d-\d\d \d\d:\d\dZ/, 'TIME'), [
    `search · "expired token" · 1 turn with all the words, best first · version ${version}`,
    'To read one, open its position, such as {"capture":"aaaaaaaa","open":"t1"}. A result says where the words are, not that it answers the question.', '',
    't1 in aaaaaaaa  claude-code  TIME · 1 tool call · changed src/auth.ts',
    '    in        fix the login screen',
    '    match     reply: The token had expired.', '',
    '', 'complete · 7 lines'].join('\n'));
  assert.match(await find({ search: ['npm publish'] }), /^t2 in aaaaaaaa .*\n.*\n {4}match {5}command: npm publish --tag next$/m);
  assert.match(await find({ search: ['auth.ts'] }), /match {5}changed file: src\/auth\.ts/);
  assert.deepEqual(places(await find({ search: ['button colour'] })), ['bbbbbbbb t1']);
  // Tool output is not searched.
  assert.match(await find({ search: ['zzoutput'] }), /No turn matches/);
}));

test('a typed question and several phrasings find a turn that holds only some of the words', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'rename a session', 'Sessions can be renamed in the dashboard.');
  await turn('aaaaaaaa-1', 'unrelated', 'Nothing here.');
  const typed = await find({ search: ['where did we decide to name sessions'] });
  assert.deepEqual(places(typed), ['aaaaaaaa t1']);
  assert.match(typed, /0 turns with all the words, 1 with some/);
  assert.match(typed, /match {5}(reply|input) \(some of the words\): /);
  assert.deepEqual(places(await find({ search: ['title conversations', 'session rename'] })), ['aaaaaaaa t1']);
  // Nothing typed is read as search syntax.
  for (const odd of ['"', 'a"b OR', 'NEAR(', 'input:rename', '* ^', '--', 'the']) await find({ search: [odd] });
}));

test('each match line is from its own turn', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1');
  for (let i = 1; i <= 4; i++) await turn('aaaaaaaa-1', `question ${i}`, `walrus number ${i}`);
  const text = await find({ search: ['walrus'] });
  for (let i = 1; i <= 4; i++) assert.match(text, new RegExp(`^t${i} in .*\\n.*question ${i}\\n.*reply: walrus number ${i}$`, 'm'));
}));

test('file and since narrow a search, and file alone lists the turns that changed it', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'walrus one', 'ok', { file: 'src/a.ts' });
  await turn('aaaaaaaa-1', 'walrus two', 'ok', { file: 'src/b.ts' });
  assert.deepEqual(places(await find({ search: ['walrus'], file: 'SRC\\a.ts' })), ['aaaaaaaa t1']);
  assert.match(await find({ file: 'src/' }), /^search · changed "src" · 2 turns, newest first/);
  assert.deepEqual(places(await find({ file: 'src/' })), ['aaaaaaaa t2', 'aaaaaaaa t1']);
  assert.equal(places(await find({ search: ['walrus'], since: day })).length, 2);
  assert.match(await find({ search: ['walrus'], since: '2999-01-01' }), /No turn matches/);
  await assert.rejects(find({ since: day }), /since goes with search or file/);
  await assert.rejects(find({ search: ['x'], since: 'last week' }), /use a date/);
  await assert.rejects(find({ search: ['x'], capture: 'latest' }), /no capture/);
  await assert.rejects(find({ search: ['x'], commit: 'HEAD' }), /either commit or search/);
}));

test('file matches whole parts of a path: the file, a folder, or the end of a path', () => project(async ({ root, open, turn, find }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'one', 'ok', { file: 'src/cli.ts' });
  await turn('aaaaaaaa-1', 'two', 'ok', { file: 'test/somecli.ts' });
  await turn('aaaaaaaa-1', 'three', 'ok', { file: 'src/read/search.ts' });
  await turn('aaaaaaaa-1', 'four', 'ok', { file: 'srcs/other.ts' });
  const found = async (file: string) => places(await find({ file })).map(p => p.split(' ')[1]).sort();
  assert.deepEqual(await found('cli.ts'), ['t1']);
  assert.deepEqual(await found('src/cli.ts'), ['t1']);
  assert.deepEqual(await found('./SRC\\CLI.ts'), ['t1']);
  assert.deepEqual(await found('src'), ['t1', 't3']);
  assert.deepEqual(await found('src/'), ['t1', 't3']);
  assert.deepEqual(await found('read'), ['t3']);
  assert.deepEqual(await found('read/search.ts'), ['t3']);
  assert.deepEqual(await found('li.ts'), []);
  assert.deepEqual(await found('sr'), []);
  // A full path is taken from the project's top (here the folder that holds the data folder).
  assert.deepEqual(await found(path.join(root, 'src', 'cli.ts')), ['t1']);
  await assert.rejects(find({ file: path.join(path.dirname(root), 'elsewhere.ts') }), /not inside this project/);
  await assert.rejects(find({ file: './' }), /names a file or a folder/);
}));

test('since counts from midnight here, says the moment, and refuses a day the calendar does not have', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'walrus', 'ok');
  const [y, m, d] = day.split('-').map(Number);
  const moment = new Date(y, m - 1, d).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
  const text = await find({ search: ['walrus'], since: day });
  assert.match(text, new RegExp(`^search · "walrus" · since ${day} \\(from ${moment}, midnight here\\) · 1 turn`));
  await assert.rejects(find({ search: ['walrus'], since: '2026-02-30' }), /not a day of the calendar/);
  await assert.rejects(find({ search: ['walrus'], since: '2026-13-01' }), /not a day of the calendar/);
}));

test('since compares moments, whatever form a recorded time takes', () => {
  const index = new SearchIndex();
  const turn = (position: string, at: string) => ({ position, at, label: 'in', facts: '', input: 'walrus', reply: '', commands: '', files: [], unfinished: false });
  index.sync([{ id: 'a', stamp: '1', turns: () => [turn('t1', '2026-12-01T04:00:00.000Z'), turn('t2', '2026-12-01T10:00:00+05:30'), turn('t3', '2026-12-01T05:00:00Z')] }]);
  // Midnight in India is 18:30 the day before in UTC; 10:00 in India is 04:30 UTC.
  const after = (since: string) => index.find({ phrases: ['walrus'], since }).map(h => h.position).sort();
  assert.deepEqual(after('2026-11-30T18:30:00.000Z'), ['t1', 't2', 't3']);
  assert.deepEqual(after('2026-12-01T04:15:00.000Z'), ['t2', 't3']);
  assert.deepEqual(after('2026-12-01T04:45:00.000Z'), ['t3']);
});

test('a turn read only in part is named, and the next search reads it again though its session did not change', t => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'question', 'the narwhal answer');
  const read = EvidenceReader.prototype.read;
  let fail = true;
  t.mock.method(EvidenceReader.prototype, 'read', function (this: EvidenceReader, record: any, section: any) {
    // A file held open for a moment: the reply cannot be read during the first search.
    if (fail && record.type === 'agent_settled') { throw new Error('EBUSY: resource busy or locked'); }
    return read.call(this, record, section);
  });
  const first = await find({ search: ['narwhal'] });
  fail = false;
  assert.match(first, /^searched in part: t1 in session aaaaaaaa-1, of which some could not be read; the next search reads them again$/m);
  assert.match(first, /No turn matches/);
  // Only another session moves: this one's records are as they were.
  await turn('bbbbbbbb-2', 'elsewhere', 'ok');
  const again = await find({ search: ['narwhal'] });
  assert.deepEqual(places(again), ['aaaaaaaa t1']);
  assert.doesNotMatch(again, /searched in part/);
}));

test('a match with a very long word keeps every page to whole results, the same from nothing', () => project(async ({ open, turn, find, data }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2'); await open('cccccccc-3'); await open('dddddddd-4'); await open('eeeeeeee-5');
  const long = 'z'.repeat(5000);
  for (const s of ['aaaaaaaa-1', 'bbbbbbbb-2', 'cccccccc-3', 'dddddddd-4', 'eeeeeeee-5']) for (let i = 0; i < 3; i++) await turn(s, 'question', `walrus ${long} ${long}`);
  const pages: string[] = [];
  let request: object = { search: ['walrus'] };
  for (;;) {
    const page = await find(request);
    pages.push(page);
    const next = /continue: (\{.*\})$/.exec(page);
    if (!next) break;
    request = JSON.parse(next[1]);
  }
  assert.deepEqual(pages.map(page => places(page).length), [10, 5]);
  for (const page of pages) {
    assert.doesNotMatch(page, /⤷/);
    const body = page.split('\n').slice(0, -2);
    // Every result whole: four lines from its first, its match filled in.
    for (const [i, line] of body.entries()) if (/^t\d+ in /.test(line)) assert.match(body[i + 2], /^ {4}match {5}reply: walrus z{100}… z{100}…$/);
  }
  const fresh = new ReadStore(data);
  try {
    const at = versionOf(pages[0]);
    assert.equal(pages[1], ledger(fresh, { glance: true, ...JSON.parse(/continue: (\{.*\})$/.exec(pages[0])![1]) }));
    assert.equal(pages[0], ledger(fresh, { glance: true, search: ['walrus'], at }));
  } finally { fresh.close(); }
}));

test('a search is pinned to its version, sees new evidence without one, and puts the turn that asks last', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'walrus', 'done');
  const before = await find({ search: ['walrus'] });
  const at = Number(/version (\d+)/.exec(before)![1]);
  await turn('bbbbbbbb-2', 'where did we do the walrus thing', '', { settle: false, pending: true, command: 'sleep 1' });
  const asking = await find({ search: ['walrus', 'where did we do the walrus thing'] });
  assert.deepEqual(places(asking), ['aaaaaaaa t1', 'bbbbbbbb t1']);
  assert.match(asking, /^t1 in bbbbbbbb .* · not finished at this version · /m);
  const pinned = Number(/version (\d+)/.exec(asking)![1]);
  await turn('bbbbbbbb-2', 'next', 'ok');
  assert.doesNotMatch(await find({ search: ['walrus'] }), /not finished/);
  assert.equal(await find({ search: ['walrus', 'where did we do the walrus thing'], at: pinned }), asking);
  assert.equal(await find({ search: ['walrus'], at }), before);
}));

test('a long list pages by whole results, and one session does not fill the first page', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  for (let i = 0; i < 14; i++) await turn('aaaaaaaa-1', 'walrus walrus', 'walrus');
  await turn('bbbbbbbb-2', 'a much longer sentence that mentions a walrus only once among many other words', 'ok');
  const first = await find({ search: ['walrus'] });
  assert.equal(places(first)[3], 'bbbbbbbb t1');
  const seen = places(first);
  assert.equal(seen.length, 10);
  for (let page = first; ;) {
    const next = /continue: (\{.*\})$/.exec(page);
    if (!next) { assert.match(page, /complete · lines/); break; }
    page = await find(JSON.parse(next[1]));
    assert.match(page, /^t\d+ in /);
    assert.doesNotMatch(page, /match {5}changed the file/);
    seen.push(...places(page));
  }
  assert.equal(new Set(seen).size, 15);
}));

test('a deleted session is gone from search', () => project(async ({ open, turn, find, daemon }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'walrus', 'done');
  assert.equal(places(await find({ search: ['walrus'] })).length, 1);
  await closeSession(daemon.connection, 'aaaaaaaa-1');
  await call(daemon.connection, '/delete', { sessions: ['aaaaaaaa-1'] });
  assert.match(await find({ search: ['walrus'] }), /No turn matches/);
}));

test('commands that read Wisdom are not searched', () => project(async ({ open, turn, find }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'look it up', 'ok', { command: 'wisdom glance --search walrus' });
  await turn('bbbbbbbb-2', 'x', 'y');
  assert.match(await find({ search: ['walrus'] }), /No turn matches/);
}));

test('shares and fetched sessions are searched too, each under its own name, beside your own of the same ID', () => project(async ({ open, turn, daemon }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'walrus', 'mine');
  // Teammates' sessions as the daemon passes them: a share, and a fetched session with your own session's ID.
  await project(async other => {
    await other.open('cccccccc-3'); await other.turn('cccccccc-3', 'walrus', 'theirs');
    await other.open('aaaaaaaa-1'); await other.turn('aaaaaaaa-1', 'walrus', 'another machine under my ID');
    const shared = { project: 'their-project', sharedAt: '2026-01-01T00:00:00Z' };
    const store: any = { dataDir: other.daemon.captures.dataDir, database: other.daemon.captures.database, get: (id: string) => other.daemon.captures.get(id), shared };
    const list = [{ name: 'c0ffee01', captureId: 'cccccccc-3', harness: 'claude-code', startedAt: '', turns: 1, store, ...shared },
      { name: 'rec-b/aaaaaaaa-1', captureId: 'aaaaaaaa-1', harness: 'claude-code', startedAt: '', turns: 1, store, fetched: true, recorder: 'rec-b', ...shared }];
    const text = ledger(daemon.captures, { glance: true, search: ['walrus'] }, list);
    assert.deepEqual(places(text).sort(), ['aaaaaaaa t1', 'c0ffee01 t1', 'rec-b/aaaaaaaa-1 t1']);
    assert.match(text, /^t1 in c0ffee01  claude-code .*share of session cccccccc-3 from their-project/m);
    assert.match(text, /^t1 in rec-b\/aaaaaaaa-1  claude-code .*fetched for a commit, session aaaaaaaa-1/m);
  });
}));

test('closing a session changes no search already answered, and an interrupted turn is not put last', () => project(async ({ open, turn, find, daemon }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'walrus', 'done');
  await turn('bbbbbbbb-2', 'walrus walrus', '', { settle: false });
  const before = await find({ search: ['walrus'] });
  assert.doesNotMatch(before, /not finished/);
  assert.equal(places(before).length, 2);
  await closeSession(daemon.connection, 'bbbbbbbb-2');
  assert.equal(await find({ search: ['walrus'], at: Number(/version (\d+)/.exec(before)![1]) }), before);
}));

test('a session that cannot be read is named, and the others are still searched', () => project(async ({ open, turn, find, daemon }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'walrus', 'done');
  await turn('bbbbbbbb-2', 'walrus', 'done');
  const { sql } = daemon.captures.database;
  sql.prepare("INSERT INTO records(id,capture_id,seq,type,body) VALUES('damaged','bbbbbbbb-2',999,'gap','{bad')").run();
  const text = await find({ search: ['walrus'] });
  assert.deepEqual(places(text), ['aaaaaaaa t1']);
  assert.match(text, /^not searched: session bbbbbbbb-2, which could not be read: .+$/m);
  sql.prepare("DELETE FROM records WHERE id='damaged'").run();
  // The same search at the same version is the same answer: read again once the version moves.
  assert.equal(await find({ search: ['walrus'] }), text);
  await turn('aaaaaaaa-1', 'something else', 'done');
  const again = await find({ search: ['walrus'] });
  assert.equal(places(again).length, 2);
  assert.doesNotMatch(again, /not searched/);
}));

test('an older version is searched without reading unchanged sessions or disturbing the newest', () => {
  const reads: string[] = [];
  const session = (id: string, stamp: string, input: string) => ({ id, stamp, turns: () => { reads.push(`${id}@${stamp}`);
    return [{ position: 't1', at: '2026-01-01', label: 'in', facts: 'no changes', input, reply: '', commands: '', files: ['src/A.ts', 'b.ts'], unfinished: false }]; } });
  const now = new SearchIndex(), old = new SearchIndex();
  const newest = [session('a', '1', 'walrus'), session('b', '2', 'walrus later')], before = [session('a', '1', 'walrus'), session('b', '1', 'tusk')];
  now.sync(newest); old.sync(before, now);
  assert.deepEqual(reads, ['a@1', 'b@2', 'b@1']);
  now.sync(newest); old.sync(before, now);
  assert.equal(reads.length, 3);
  assert.deepEqual(old.find({ phrases: ['walrus'] }).map(h => h.session), ['a']);
  // A copied session is the same as one read: files keep their case and their separate names.
  const fresh = new SearchIndex(); fresh.sync(before);
  assert.deepEqual(old.find({ phrases: ['walrus'], file: 'src/a.ts' }).map(h => [h.session, old.snippet(h)]), fresh.find({ phrases: ['walrus'], file: 'src/a.ts' }).map(h => [h.session, fresh.snippet(h)]));
  assert.deepEqual(old.find({ phrases: ['A.ts'] }).map(h => old.snippet(h)), fresh.find({ phrases: ['A.ts'] }).map(h => fresh.snippet(h)));
});

test('a dropped session leaves no word of it in the index', () => {
  const index = new SearchIndex();
  const session = (id: string, input: string) => ({ id, stamp: '1', turns: () => [{ position: 't1', at: '2026-01-01', label: 'in', facts: '', input, reply: '', commands: '', files: [], unfinished: false }] });
  index.sync([session('a', 'zebramarker'), session('b', 'stays')]);
  // Every byte of it: rows, and FTS5's own blocks, where words are stored after their first letters.
  const { sql } = index as unknown as { sql: import('node:sqlite').DatabaseSync };
  const bytes = () => JSON.stringify(sql.prepare('SELECT * FROM turns').all()) + JSON.stringify(sql.prepare('SELECT * FROM words_content').all())
    + sql.prepare('SELECT block FROM words_data').all().map(r => Buffer.from(r.block as Uint8Array).toString('latin1')).join('');
  assert.match(bytes(), /ebramark/);
  index.keep(new Set(['b']));
  assert.doesNotMatch(bytes(), /ebramark/);
  assert.deepEqual(index.find({ phrases: ['stays'] }).map(h => h.session), ['b']);
});

test('deleting a session drops it from every index, without waiting for a search', t => project(async ({ open, turn, find, daemon }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'walrus', 'done');
  await turn('bbbbbbbb-2', 'stays', 'done');
  const at = Number(/version (\d+)/.exec(await find({ search: ['walrus'] }))![1]);
  await turn('bbbbbbbb-2', 'later', 'done');
  // Other words than the kept answer's, so this one is searched in an index of that version.
  await find({ search: ['stays'], at });
  await closeSession(daemon.connection, 'aaaaaaaa-1');
  const kept: string[][] = [];
  const keep = SearchIndex.prototype.keep;
  t.mock.method(SearchIndex.prototype, 'keep', function (this: SearchIndex, ids: Set<string>) { kept.push([...ids]); keep.call(this, ids); });
  await call(daemon.connection, '/delete', { sessions: ['aaaaaaaa-1'] });
  assert.deepEqual(kept, [['bbbbbbbb-2'], ['bbbbbbbb-2']]);
}));

/** Which turns the search index reads (not keeps), and how many times it searches. */
function watchIndex(t: import('node:test').TestContext) {
  const seen = { read: [] as string[], searches: 0 };
  const proto = SearchIndex.prototype as any;
  const write = proto.write, find = proto.find;
  t.mock.method(proto, 'write', function (this: unknown, gone: string[], changed: any[]) {
    for (const s of changed) for (const turn of s.read) if (!('kept' in turn)) seen.read.push(`${s.id.slice(0, 8)} ${turn.position}`);
    return write.call(this, gone, changed);
  });
  t.mock.method(proto, 'find', function (this: unknown, query: unknown) { seen.searches++; return find.call(this, query); });
  return seen;
}

const versionOf = (text: string) => Number(/version (\d+)/.exec(text)![1]);

test('no index is built before the first search, and a later search reads only the turns that changed', t => project(async ({ open, turn, find }) => {
  const seen = watchIndex(t);
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'walrus one', 'ok'); await turn('aaaaaaaa-1', 'walrus two', 'ok');
  await turn('bbbbbbbb-2', 'tusk', 'ok');
  // The daemon's ticks run meanwhile, and read nothing ahead.
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.deepEqual(seen.read, []);
  await find({ search: ['walrus'] });
  assert.deepEqual(seen.read.sort(), ['aaaaaaaa t1', 'aaaaaaaa t2', 'bbbbbbbb t1']);
  seen.read = [];
  await turn('aaaaaaaa-1', 'walrus three', 'ok');
  assert.deepEqual(places(await find({ search: ['walrus'] })).sort(), ['aaaaaaaa t1', 'aaaaaaaa t2', 'aaaaaaaa t3']);
  assert.deepEqual(seen.read, ['aaaaaaaa t3'], 'only the new turn is read; the other session not at all');
  seen.read = [];
  assert.equal(places(await find({ search: ['tusk'] })).length, 1);
  assert.deepEqual(seen.read, [], 'nothing changed, nothing read');
}));

test('reading on through a search\'s pages searches nothing again, though the version moved', t => project(async ({ open, turn, find, data }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  for (let i = 0; i < 14; i++) await turn('aaaaaaaa-1', 'walrus walrus', 'walrus');
  await turn('bbbbbbbb-2', 'a much longer sentence that mentions a walrus only once among many other words', 'ok');
  const first = await find({ search: ['walrus'] });
  // The agent that searched goes on working: the version moves before it reads on.
  await turn('bbbbbbbb-2', 'walrus again', 'ok');
  const fresh = new ReadStore(data);
  try {
    const revision = fresh.database.revision;
    const seen = watchIndex(t);
    const read: { request: { at: number }; page: string }[] = [];
    for (let page = first; ;) {
      const next = /continue: (\{.*\})$/.exec(page);
      if (!next) break;
      const request = JSON.parse(next[1]);
      page = await find(request);
      read.push({ request, page });
    }
    assert(read.length >= 1);
    assert(read.every(({ request }) => request.at < revision), 'each page is read at an older version');
    assert.equal(seen.searches, 0, 'no page searched again');
    assert.deepEqual(seen.read, []);
    t.mock.restoreAll();
    // Each page is the text a search from nothing at that version gives.
    for (const { request, page } of read) assert.equal(page, ledger(fresh, request));
  } finally { fresh.close(); }
}));

test('a kept answer whose turn changed before its page is read is searched again at its version', t => project(async ({ open, turn, find, data }) => {
  await open('aaaaaaaa-1');
  for (let i = 0; i < 14; i++) await turn('aaaaaaaa-1', 'walrus walrus', 'walrus');
  const first = await find({ search: ['walrus'] });
  await turn('aaaaaaaa-1', 'later', 'ok');
  const request = JSON.parse(/continue: (\{.*\})$/.exec(first)![1]);
  const seen = watchIndex(t);
  t.mock.method(SearchIndex.prototype, 'has', () => false);
  const page = await find(request);
  assert.equal(seen.searches, 1, 'searched again');
  const fresh = new ReadStore(data);
  try { assert.equal(page, ledger(fresh, request)); } finally { fresh.close(); }
}));

test('a turn read again gets a new row, and a row number is never given twice', () => {
  const index = new SearchIndex();
  const session = (stamp: string, reply: string) => ({ id: 'a', stamp, turns: (held: ReadonlyMap<string, string>) => [
    held.get('t1') === 'k1' ? { position: 't1', key: 'k1', kept: true as const } : { position: 't1', key: 'k1', at: '2026-01-01', label: 'in', facts: '', input: 'walrus', reply: '', commands: '', files: [], unfinished: false },
    { position: 't2', key: reply, at: '2026-01-02', label: 'in', facts: '', input: 'walrus', reply, commands: '', files: [], unfinished: false }] });
  index.sync([session('1', 'tusk')]);
  const before = index.find({ phrases: ['walrus'] });
  const [t1, t2] = ['t1', 't2'].map(p => before.find(h => h.position === p)!.row);
  index.sync([session('2', 'kelp')]);
  assert(index.has(t1), 'an unchanged turn keeps its row');
  assert(!index.has(t2), 'a changed turn loses its row');
  const now = index.find({ phrases: ['walrus'] }).find(h => h.position === 't2')!.row;
  assert(now > t2);
  assert.deepEqual(index.find({ phrases: ['kelp'] }).map(h => h.position), ['t2']);
  assert.deepEqual(index.find({ phrases: ['tusk'] }), []);
});

test('reading only the turns that changed always gives what reading everything gives', () => project(async ({ open, turn, find, send, data, workspace }) => {
  const ids = ['aaaaaaaa-1', 'bbbbbbbb-2', 'cccccccc-3'];
  for (const id of ids) await open(id);
  const words = ['walrus', 'tusk', 'kelp', 'seal'];
  let seed = 7;
  const pick = <T>(list: T[]) => { seed = (seed * 1103515245 + 12345) % 2147483648; return list[(seed >> 8) % list.length]; };
  const pending = new Map<string, string>();
  for (let step = 0; step < 40; step++) {
    const id = pick(ids), word = pick(words), action = pick(['turn', 'pending', 'finish', 'command', 'file']);
    if (action === 'turn') await turn(id, `${word} asked`, `${pick(words)} answered`);
    else if (action === 'pending' && !pending.has(id)) {
      const call = randomUUID();
      await send(id, 'input', { data: { text: `${word} pending` } });
      await send(id, 'tool_started', { toolCallId: call, toolName: 'Bash', data: { input: { command: `grep ${word}` } } });
      pending.set(id, call);
    } else if (action === 'finish' && pending.has(id)) {
      await send(id, 'tool_finished', { toolCallId: pending.get(id), toolName: 'Bash', isError: false, data: { content: 'x' } });
      await send(id, 'agent_settled', { data: { lastAssistantMessage: `${word} settled` } });
      pending.delete(id);
    } else if (action === 'command') {
      // A call in the turn already going: an older turn's records grow.
      const call = randomUUID();
      await send(id, 'tool_started', { toolCallId: call, toolName: 'Bash', data: { input: { command: `echo ${word}` } } });
      await send(id, 'tool_finished', { toolCallId: call, toolName: 'Bash', isError: false, data: { content: 'x' } });
    } else if (action === 'file') {
      fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
      await turn(id, `${word} edit`, 'ok', { file: `src/${word}.ts` });
    }
    for (const request of [{ search: [pick(words), `${pick(words)} ${pick(words)}`] }, { file: 'src/' }]) {
      const text = await find(request);
      const fresh = new ReadStore(data);
      try { assert.equal(text, ledger(fresh, { glance: true, ...request, at: versionOf(text) }), `step ${step} (${action})`); }
      finally { fresh.close(); }
    }
  }
}));
