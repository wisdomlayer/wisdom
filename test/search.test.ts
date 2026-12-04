import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { SearchIndex } from '../src/read/search.js';
import { ledger, warmSearch } from '../src/read/discovery.js';
import { closeSession, observeSession, openSession } from './session.js';

const day = new Date().toISOString().slice(0, 10);

async function project(run: (box: { root: string; workspace: string; daemon: Awaited<ReturnType<typeof startDaemon>>;
  turn: (session: string, input: string, reply: string, options?: { command?: string; file?: string; settle?: boolean; pending?: boolean }) => Promise<void>;
  open: (session: string) => Promise<void>; find: (request: object) => Promise<string> }) => Promise<void>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-search-')));
  const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
  const daemon = await startDaemon(path.join(root, 'data'), 0);
  const c = daemon.connection;
  const send = (session: string, type: string, extra: object = {}) => observeSession(c, session, { observationId: randomUUID(), type, ...extra });
  try {
    await run({ root, workspace, daemon,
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
  assert.match(await find({ file: 'src/' }), /^search · changed "src\/" · 2 turns, newest first/);
  assert.deepEqual(places(await find({ file: 'src/' })), ['aaaaaaaa t2', 'aaaaaaaa t1']);
  assert.equal(places(await find({ search: ['walrus'], since: day })).length, 2);
  assert.match(await find({ search: ['walrus'], since: '2999-01-01' }), /No turn matches/);
  await assert.rejects(find({ since: day }), /since goes with search or file/);
  await assert.rejects(find({ search: ['x'], since: 'last week' }), /use a date/);
  await assert.rejects(find({ search: ['x'], capture: 'latest' }), /no capture/);
  await assert.rejects(find({ search: ['x'], commit: 'HEAD' }), /either commit or search/);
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

test('commands that read Wisdom are not searched, and warming reads each session once', () => project(async ({ open, turn, find, daemon }) => {
  await open('aaaaaaaa-1'); await open('bbbbbbbb-2');
  await turn('aaaaaaaa-1', 'look it up', 'ok', { command: 'wisdom glance --search walrus' });
  await turn('bbbbbbbb-2', 'x', 'y');
  let reads = 0;
  while (warmSearch(daemon.captures)) reads++;
  assert(reads <= 2); // the daemon may have warmed some already
  assert.match(await find({ search: ['walrus'] }), /No turn matches/);
}));

test('imported sessions are searched too, unless this project recorded them itself', () => project(async ({ open, turn, daemon }) => {
  await open('aaaaaaaa-1');
  await turn('aaaaaaaa-1', 'walrus', 'mine');
  // A shared copy as the daemon passes it: its store, and its line in the session list.
  await project(async other => {
    await other.open('cccccccc-3'); await other.turn('cccccccc-3', 'walrus', 'theirs');
    await other.open('aaaaaaaa-1'); await other.turn('aaaaaaaa-1', 'walrus', 'a copy of mine');
    const shared = { project: 'their-project', sharedAt: '2026-01-01T00:00:00Z' };
    const copy: any = { dataDir: other.daemon.captures.dataDir, database: other.daemon.captures.database, get: (id: string) => other.daemon.captures.get(id), shared };
    const list = ['cccccccc-3', 'aaaaaaaa-1'].map(captureId => ({ captureId, harness: 'claude-code', startedAt: '', turns: 1, ...shared }));
    const text = ledger(daemon.captures, { glance: true, search: ['walrus'] }, list, id => id === 'cccccccc-3' ? copy : daemon.captures);
    assert.deepEqual(places(text).sort(), ['aaaaaaaa t1', 'cccccccc t1']);
    assert.match(text, /^t1 in cccccccc .*shared copy from their-project/m);
    assert.doesNotMatch(text, /a copy of mine/);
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
  // Reading ahead does not try it again and again.
  while (warmSearch(daemon.captures));
  sql.prepare("DELETE FROM records WHERE id='damaged'").run();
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
  await find({ search: ['walrus'], at });
  await closeSession(daemon.connection, 'aaaaaaaa-1');
  const kept: string[][] = [];
  const keep = SearchIndex.prototype.keep;
  t.mock.method(SearchIndex.prototype, 'keep', function (this: SearchIndex, ids: Set<string>) { kept.push([...ids]); keep.call(this, ids); });
  await call(daemon.connection, '/delete', { sessions: ['aaaaaaaa-1'] });
  assert.deepEqual(kept, [['bbbbbbbb-2'], ['bbbbbbbb-2']]);
}));
