/** The library another program reads sessions with (src/library.ts, docs/library.md): the same text
 * an imported copy gives, from bytes, with nothing written. test/golden.test.ts compares it with the
 * golden replies too. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { draftShare, writeShare } from '../src/share/share.js';
import { SharedLibrary } from '../src/share/shared.js';
import { ledger } from '../src/read/discovery.js';
import { answer, answerCommit, builtInFilters, openSession, type ReadFilter, type ReadItem, type ReadRequest } from '../src/library.js';
import { openSession as record, observeSession } from './session.js';

/** Two recorded sessions, the first with a long turn, a failure, a subagent and native lines; shared
 * together in `both` and the first alone in `one`. */
async function shares() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-library-')));
  const daemon = await startDaemon(path.join(root, '.wisdom'), 0);
  const transcript = path.join(root, 'main.jsonl'); fs.writeFileSync(transcript, '');
  try {
    const c = daemon.connection;
    const { captureId: first } = await record(c, { harness: 'claude-code', sessionId: 'library-session-1', workspaceRoot: root, source: null });
    const send = (body: Record<string, unknown>) => observeSession(c, first, { observationId: randomUUID(), ...body });
    await send({ type: 'session_started', source: transcript, data: { sessionId: 'library-session-1', source: transcript } });
    await send({ type: 'input', data: { text: 'Run the tests. Café, 你好.' } });
    fs.appendFileSync(transcript, JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-20T10:00:02.000Z',
      message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Running them — now.' }] } }) + '\n');
    await send({ type: 'tool_started', toolCallId: 'b', toolName: 'Bash', data: { input: { command: 'npm test' } } });
    await send({ type: 'tool_finished', toolCallId: 'b', toolName: 'Bash', isError: true, data: { response: { stdout: Array.from({ length: 4000 }, (_, i) => `line ${i} of a long output`).join('\n') } } });
    await send({ type: 'subagent_started', agentId: 'kid', data: { agentType: 'Explore' } });
    await send({ type: 'tool_started', toolCallId: 'g', toolName: 'Glob', agentId: 'kid', data: { input: { pattern: '*' } } });
    await send({ type: 'tool_finished', toolCallId: 'g', toolName: 'Glob', agentId: 'kid', isError: false, data: { response: { filenames: ['a.ts'] } } });
    await send({ type: 'subagent_stopped', agentId: 'kid', data: { agentType: 'Explore', lastAssistantMessage: 'One file.' } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'One failed.' } });
    const { captureId: second } = await record(c, { harness: 'pi', sessionId: 'library-session-2', workspaceRoot: root, source: null });
    await observeSession(c, second, { observationId: randomUUID(), type: 'input', data: { text: 'And the other?' } });
    await observeSession(c, second, { observationId: randomUUID(), type: 'agent_settled', data: { lastAssistantMessage: 'Fine.' } });
    const file = async (name: string, ids: string[]) => {
      const out = path.join(root, `${name}.wisdom-share`);
      writeShare(await draftShare(c, ids), [], out);
      return out;
    };
    return { root, first, second, one: await file('one', [first]), both: await file('both', [first, second]) };
  } finally { await daemon.close(); }
}

test('a session opened from a share file\'s bytes reads as the imported copy does, word for word', async () => {
  const { root, first, second, one, both } = await shares();
  const library = new SharedLibrary(path.join(root, 'shared'));
  try {
    for (const [file, id] of [[one, first], [both, first], [both, second]]) {
      const store = library.import(file).store;
      const session = openSession(fs.readFileSync(file), { name: 'theirs', session: id });
      assert.deepEqual([session.id, session.name, session.harness], [id, 'theirs', id === first ? 'claude-code' : 'pi']);
      const requests: ReadRequest[] = [{ glance: true }, { open: 't1' }, ...(id === first ? [{ open: 't1/c1' }, { open: 'a1' }, { open: 't1/c1', from: 3 }] : [])];
      for (const request of requests) {
        const got = await answer(session, request);
        assert.equal(got, ledger(store, { ...request, capture: id }, [], undefined, { as: 'theirs', lines: [] }), JSON.stringify(request));
        assert.ok(!('glance' in request) || /^shared copy from /m.test(got));
      }
      session.close();
    }

    // The request a long reply ends with goes back in as it is.
    const session = openSession(fs.readFileSync(one), { name: 'theirs' });
    const long = await answer(session, { open: 't1/c1' });
    const next = /continue: (\{.*\})/.exec(long.split('\n').at(-1)!)?.[1];
    assert.ok(next?.includes('"theirs"'), long.split('\n').at(-1));
    assert.match(await answer(session, JSON.parse(next!)), /line 3999 of a long output/);
    session.close();
  } finally { library.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('what cannot be read is refused in words, and a closed session answers nothing', async () => {
  const { root, first, one, both } = await shares();
  try {
    const bytes = fs.readFileSync(one);
    const lines = zlib.gunzipSync(bytes).toString('utf8').trimEnd().split('\n');
    const packed = (changed: string[]) => zlib.gzipSync(changed.join('\n') + '\n');
    assert.throws(() => openSession(fs.readFileSync(both)), /The share file holds 2 sessions; name one: library-session-1, library-session-2/);
    assert.throws(() => openSession(bytes, { session: 'other' }), /does not hold session other/);
    assert.throws(() => openSession(packed(lines.slice(0, -1)), { name: 'abc' }), /abc is incomplete/);
    assert.throws(() => openSession(packed(lines.map(line => line.replace('line 7 of', 'line 8 of')))), /is damaged/);
    assert.throws(() => openSession(zlib.gzipSync('{"kind":"other"}\n')), /is not a Wisdom share file/);
    assert.throws(() => openSession(packed(lines.map(line => line.replace(/"path":"payloads\/[a-f0-9]+"/, '"path":"../../out"')))), /holds a file Wisdom will not write/);

    const session = openSession(bytes);
    assert.equal(session.name, first);
    await assert.rejects(answer(session, { open: 't9' }), /t9/);
    await assert.rejects(answer(session, {}), /exactly one of glance or open/);
    await assert.rejects(answer(session, { glance: true, capture: 'latest' }), /This is session library-session-1, not "latest"/);
    await assert.rejects(answer(session, { glance: true, commit: 'HEAD' } as ReadRequest), /commit is not a read of one session/);
    await assert.rejects(answer(session, { glance: true, search: ['x'] } as ReadRequest), /search is not a read of one session/);
    session.close(); session.close();
    await assert.rejects(answer(session, { glance: true }), /is closed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the library is what the package offers as /read, its types stand alone, and it writes nothing', async () => {
  const { root, one } = await shares();
  const project = fileURLToPath(new URL('../../', import.meta.url));
  const written: string[] = [], real = { writeFileSync: fs.writeFileSync, mkdirSync: fs.mkdirSync };
  try {
    const bytes = fs.readFileSync(one);
    const offered = await import('@wisdomlayer/wisdom/read' as string) as typeof import('../src/library.js');
    assert.deepEqual(Object.keys(offered).sort(), ['answer', 'answerCommit', 'builtInFilters', 'openSession']);
    await assert.rejects(import('@wisdomlayer/wisdom/dist/src/storage/ledger.js' as string), /not defined by "exports"/);
    const types = fs.readFileSync(path.join(project, 'dist/src/library.d.ts'), 'utf8');
    assert.doesNotMatch(types, /from '\.|import\(/, 'only library.d.ts ships, so it may name no other file');

    fs.writeFileSync = ((file: string) => { written.push(file); }) as typeof fs.writeFileSync;
    fs.mkdirSync = ((dir: string) => { written.push(dir); }) as typeof fs.mkdirSync;
    const session = offered.openSession(bytes);
    assert.match(await offered.answer(session, { glance: true }), /^session library-session-1/);
    await offered.answer(session, { open: 't1' });
    session.close();
    assert.deepEqual(written, []);
  } finally { Object.assign(fs, real); fs.rmSync(root, { recursive: true, force: true }); }
});

test('only the filters the program passes can run, only when asked for, and each says what it left out', async () => {
  const { root, one } = await shares();
  try {
    const session = openSession(fs.readFileSync(one), { name: 'theirs' });
    const calls = (item: ReadItem) => item.kind === 'toolCall' && !!item.output;
    const short: ReadFilter = { name: 'short', applies: calls, filter: item => ({ item: { ...item, output: { text: item.output!.text.slice(0, 40) } }, left: 'all but 40 characters' }) };
    const edits: ReadFilter = { name: 'edits', applies: calls, filter: item => { (item.output as { text: string }).text = 'edited'; return { item, left: 'the rest' }; } };
    const swaps: ReadFilter = { name: 'swaps', applies: calls, filter: item => { (item as { output: object }).output = { text: 'swapped' }; return { item, left: 'the rest' }; } };
    const filters = [...builtInFilters, short, edits, swaps];
    const whole = await answer(session, { open: 't1/c1' });

    // Passing filters runs none of them.
    assert.equal(await answer(session, { open: 't1/c1' }, { filters }), whole);
    assert.equal(await answer(session, { open: 't1/c1', raw: true }, { filters }), whole);
    const shortened = await answer(session, { open: 't1/c1', filter: ['short'] }, { filters });
    assert.match(shortened, /^filters  short · open t1\/c1 --raw for every item whole$/m);
    assert.match(shortened, /filtered by short: all but 40 characters · open t1\/c1 --raw for all/);
    assert.doesNotMatch(shortened, /line 100 of/);

    // Changing the item it was given is a failure that shows, never a silent change.
    for (const name of ['edits', 'swaps']) {
      const text = await answer(session, { open: 't1/c1', filter: [name] }, { filters });
      assert.match(text, new RegExp(`filter ${name} failed: .*; showing it whole`));
      assert.match(text, /line 100 of a long output/);
      assert.doesNotMatch(text, /edited|swapped|filtered by/);
    }

    // The next page is read with the same filter.
    const grows: ReadFilter = { name: 'grows', applies: calls, filter: item => ({ item: { ...item, output: { text: Array.from({ length: 2000 }, (_, i) => `row ${i} ${'x'.repeat(60)}`).join('\n') } }, left: 'nothing; longer' }) };
    const first = await answer(session, { open: 't1/c1', filter: ['grows'] }, { filters: [grows] });
    const next = JSON.parse(/continue: (\{.*\})/.exec(first)![1]!);
    assert.deepEqual(next.filter, ['grows']);
    assert.match(await answer(session, next, { filters: [grows] }), /row 1999/);

    await assert.rejects(answer(session, { open: 't1', filter: ['test-failures'] }), /No filter is named test-failures here\. None is allowed\./);
    await assert.rejects(answer(session, { open: 't1', filter: ['other'] }, { filters: builtInFilters }), /No filter is named other here\. There is: test-failures\./);
    await assert.rejects(answer(session, { glance: true, filter: ['short'] }, { filters }), /filter and raw go with open/);
    await assert.rejects(answer(session, { open: 't1', raw: true, filter: ['short'] }, { filters }), /Send either filter or raw/);
    await assert.rejects(answer(session, { open: 't1', filter: 'short' as unknown as string[] }, { filters }), /Invalid ledger request/);
    await assert.rejects(answer(session, { open: 't1' }, { filters: [short, short] }), /Two filters are named short/);
    await assert.rejects(answer(session, { open: 't1' }, { filters: [{ ...short, name: 'Bad Name' }] }), /Not a filter: "Bad Name"/);
    session.close();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const sha = (n: number) => String(n).repeat(40);
const step = (session: string, position: string, more: object = {}) => ({ session, position, attribution: 'observed-during-tool', before: 'b', after: 'a', ...more });
/** A stored record: one file, one piece, from the steps given. */
const recordOf = (commit: string, steps: object[], more: object = {}) => ({
  kind: 'wisdom-commit-record', version: 1, made: 'commit', madeAt: '2026-11-20T10:00:05.000Z', wisdomVersion: '0.13.0', recorder: 'rec-a',
  commit: { sha: commit, parent: sha(0), subject: `work ${commit[0]}`, committedAt: '2026-11-20T10:00:00Z', tree: 't' }, steps,
  files: [{ path: 'a.ts', operation: 'modify', added: 1, removed: 1, complete: true, chain: steps.map((_, i) => i), pieces: [{ header: '@@ -1 +1 @@', steps: steps.map((_, i) => i), unexplained: 0 }] }],
  sessions: [...new Set(steps.map((s: any) => s.session))].map(id => ({ id, harness: 'claude-code', positions: steps.filter((s: any) => s.session === id).map((s: any) => s.position), turns: [1, 1] })), ...more });
const linkOf = (commit: string, from: string[], more: object = {}) => ({ kind: 'wisdom-commit-link', version: 1, commit, from, how: 'amend', basis: 'git', writtenAt: '', writer: 'rec-a', ...more });
/** A source that answers from maps, as JSON text, later; and what it was asked. */
function held(records: object[], links: object[] = []) {
  const asked: string[] = [];
  const find = (kind: string, all: object[], idOf: (item: any) => string) => async (commit: string) => {
    asked.push(`${kind} ${commit[0]}`);
    const found = all.find(item => idOf(item) === commit);
    return found && JSON.stringify(found);
  };
  return { asked, record: find('record', records, r => r.commit.sha), link: find('link', links, l => l.commit) };
}

test('a commit is read from its record and links alone: rewritten commits lead to the work, and what git knew is said to be unknown', async () => {
  const read = (n: number, source: Parameters<typeof answerCommit>[1]) => answerCommit({ glance: true, commit: sha(n) }, source);
  const work = [step('session-one-1', 't1/c1')];

  // No record: said, never worked out.
  const none = await read(1, held([]));
  assert.match(none, /^commit 111111111111\nno record of this commit was given, so what made it is not known here$/m);
  assert.doesNotMatch(none, /worked out|not recorded/);

  // Its own record explains it: the link is told, the records behind it are not asked for beyond one.
  const own = held([recordOf(sha(1), work, { patchId: 'p1' }), recordOf(sha(2), work, { patchId: 'p2' })], [linkOf(sha(1), [sha(2)])]);
  const amended = await read(1, own);
  assert.match(amended, /1 step not checked: their sessions were not given/);
  assert.match(amended, /its change differs from the commit it came from \(edited in the rewrite\)/);
  assert.match(amended, /the record from before: commit 222222222222/);
  assert.deepEqual(own.asked.sort(), ['link 1', 'record 1', 'record 2']);
  assert.doesNotMatch(await read(1, held([recordOf(sha(1), work, { patchId: 'p' }), recordOf(sha(2), work, { patchId: 'p' })], [linkOf(sha(1), [sha(2)])])), /edited in the rewrite/);
  assert.match(await read(1, held([recordOf(sha(1), work), recordOf(sha(2), work)], [linkOf(sha(1), [sha(2)])])), /whether the change was edited in the rewrite is not known here/);

  // A squash of two, one of them amended before, one not held; and links that go round in a circle.
  const squash = held([recordOf(sha(4), work)], [linkOf(sha(1), [sha(2), sha(3)], { how: 'squash-merge', basis: 'github', pr: 7 }), linkOf(sha(2), [sha(4)]), linkOf(sha(4), [sha(1)])]);
  const merged = await read(1, squash);
  assert.match(merged, /no record of its own/);
  assert.match(merged, /squash merge of PR #7.*it came from 2 commits/);
  assert.match(merged, /── from: 444444444444\nthrough 222222222222: /);
  assert.match(merged, /── from: 333333333333\nno record of this commit was given: not pushed, or made without Wisdom$/m);
  assert.doesNotMatch(merged, /wisdom team fetch|wisdom glance/, 'no advice for a project this reader may not have');
  assert.equal(new Set(squash.asked).size, squash.asked.length, 'each is asked for once');

  // Given as an object or as bytes: the same.
  const plain = recordOf(sha(1), work);
  assert.equal(await read(1, { record: c => c === sha(1) ? plain : undefined }), await read(1, { record: c => c === sha(1) ? Buffer.from(JSON.stringify(plain)) : undefined }));

  await assert.rejects(answerCommit({ commit: 'HEAD' }, held([])), /needs the full commit hash, not "HEAD"/);
  await assert.rejects(answerCommit({ commit: sha(1), at: 3 } as any, held([])), /at does not go with commit/);
  await assert.rejects(answerCommit({ commit: sha(1), from: 0 }, held([])), /from needs a line number/);
  await assert.rejects(read(1, { record: () => plain && recordOf(sha(2), work) }), /is of another commit, 222222222222/);
  await assert.rejects(read(1, { record: () => '{oops' }), /The record given for commit 111111111111 is not JSON/);
  await assert.rejects(read(1, { record: () => ({ kind: 'other' }) }), /is not a commit record this version reads/);
  await assert.rejects(read(1, { record: () => undefined, link: () => linkOf(sha(2), [sha(3)]) }), /is not a link of that commit/);
});

test('a commit\'s steps are checked against the sessions given, each under the name the program gave it', async () => {
  const { root, first, one } = await shares();
  try {
    const session = openSession(fs.readFileSync(one), { name: 'maya/tests' });
    const asked: string[] = [];
    const record = recordOf(sha(1), [step(first, 't1/c1'), step('not-given-1', 't2/c1')]);
    const text = await answerCommit({ commit: sha(1) }, { record: c => c === sha(1) ? record : undefined,
      session: (id, recorder) => { asked.push(`${recorder}/${id}`); return id === first ? session : undefined; } });
    assert.deepEqual(asked, [`rec-a/${first}`, 'rec-a/not-given-1']);
    // This session never made that change.
    assert.match(text, /t1\/c1 \(changed since the commit\) in session .*; t2\/c1 in session/);
    assert.match(text, /1 step changed since · 1 of 2 steps not checked: their sessions were not given/);
    assert.match(text, /^    maya\/tests  claude-code  t1\/c1/m);
    assert.match(text, /such as \{"capture":"maya\/tests","open":"t1\/c1"\}/);
    await assert.rejects(answerCommit({ commit: sha(1) }, { record: () => recordOf(sha(1), [step('not-given-1', 't1')]), session: () => session }), /Session not-given-1 was asked for, and library-session-1 given/);
    session.close();
    await assert.rejects(answerCommit({ commit: sha(1) }, { record: () => record, session: () => session }), /is closed/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a commit is read without starting git or any other process', async () => {
  const { default: child } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const real = { execFileSync: child.execFileSync, spawnSync: child.spawnSync, spawn: child.spawn, execFile: child.execFile };
  const started: string[] = [];
  for (const name of Object.keys(real) as (keyof typeof real)[]) (child as any)[name] = (file: string) => { started.push(file); throw new Error('no process here'); };
  syncBuiltinESMExports();
  try {
    await answerCommit({ commit: sha(1) }, held([recordOf(sha(2), [step('session-one-1', 't1')])], [linkOf(sha(1), [sha(2)])]));
    await answerCommit({ commit: sha(3) }, held([]));
    assert.deepEqual(started, []);
  } finally { Object.assign(child, real); syncBuiltinESMExports(); }
});
