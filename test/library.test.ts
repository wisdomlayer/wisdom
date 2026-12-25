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
import { answer, openSession, type ReadRequest } from '../src/library.js';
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
    assert.deepEqual(Object.keys(offered).sort(), ['answer', 'openSession']);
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
