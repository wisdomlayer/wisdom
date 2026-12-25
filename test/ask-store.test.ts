/** A read of a session that is not here, asked of the team's store (src/team/team-store/ask.ts):
 * only when nothing here matches, only of a store that answers reads, and with nothing sent but the
 * request. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { askStore } from '../src/team/team-store/ask.js';
import { registerStore, type StoreRead, type TeamRemote } from '../src/team/team-store/index.js';
import { openSession, observeSession } from './session.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const none = async (): Promise<never> => { throw new Error('a read must only read'); };
/** A store that only answers reads; anything else it is asked fails the test. */
const only = (read?: TeamRemote['read']): TeamRemote => ({ name: 'shelf', index: none, bring: none, bringAll: none, send: none, ...(read ? { read } : {}) });

let asked: StoreRead[] = [];
let reply: NonNullable<TeamRemote['read']> = async () => undefined;
registerStore('shelf', () => only(async (request, signal) => { asked.push(request); return reply(request, signal); }));
registerStore('mute', () => only());

/** A team project with one session of its own, on the store named. */
async function project(work: (p: { read: (request: object) => Promise<string>; dir: string; data: string; id: string; store: (name: string) => void }) => Promise<void>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-ask-')));
  execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
  const data = path.join(dir, '.wisdom'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'wisdom.json'), JSON.stringify({ project: dir }));
  const store = (name: string) => fs.writeFileSync(path.join(dir, 'wisdom-team.yaml'), `version: 1\nrepoId: ask-store-1\n${name ? `store: ${name}\n` : ''}`);
  const daemon = await startDaemon(data, 0);
  asked = []; reply = async () => undefined;
  try {
    const { captureId: id } = await openSession(daemon.connection, { harness: 'claude-code', sessionId: 'here-session-1', workspaceRoot: dir, source: null });
    await observeSession(daemon.connection, id, { observationId: randomUUID(), type: 'input', data: { text: 'Mine.' } });
    await work({ read: async request => (await call(daemon.connection, '/ledger', request)).text, dir, data, id, store });
  } finally { await daemon.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

const MISSING = 'No session matches "maya-session-9". Glance without capture to list sessions.';

test('a session that is not here is read from a team store that answers, and the reply says so', { skip: !hasGit }, async () => {
  await project(async ({ read, dir, store }) => {
    store('shelf');
    reply = async request => request.from ? 'the rest\n\ncomplete · 2 lines' : 'session maya-session-9 · codex\n\nlimited · lines 1–1 of 2 · continue: {"capture":"maya-session-9","glance":true,"at":900,"from":2}';
    const first = await read({ capture: 'maya-session-9', glance: true });
    assert.equal(first.split('\n')[0], "read from the team's store (shelf): this session is not on this machine");
    assert.equal(first.split('\n')[1], 'session maya-session-9 · codex');
    const rest = await read(JSON.parse(/continue: (\{.*\})/.exec(first)![1]));
    assert.match(rest, /^read from the team's store \(shelf\)[^\n]*\nthe rest\n/);
    await read({ capture: 'maya/x', open: 't3/c2', raw: true, at: 4 });
    // Exactly what was asked, and nothing about this machine.
    assert.deepEqual(asked, [{ capture: 'maya-session-9', glance: true }, { capture: 'maya-session-9', glance: true, at: 900, from: 2 }, { capture: 'maya/x', open: 't3/c2', raw: true, at: 4 }]);
    assert.ok(!JSON.stringify(asked).includes(path.basename(dir)));
  });
});

test('what this machine can answer, or refuses, is never sent', { skip: !hasGit }, async () => {
  await project(async ({ read, id, store }) => {
    store('shelf');
    reply = async () => 'from the store';
    for (const request of [{ glance: true }, { capture: 'latest', glance: true }, { capture: id, open: 't1' }, { capture: 'here-ses', glance: true }, { glance: true, search: ['nothing-here'] }]) {
      assert.doesNotMatch(await read(request), /the team's store|from the store/, JSON.stringify(request));
    }
    for (const request of [{ capture: id, open: 't9' }, { capture: 'maya-session-9' }, { capture: 'maya-session-9', open: 't1', raw: true, filter: ['test-failures'] },
      { capture: 'maya-session-9', open: 't1', other: 1 }, { capture: 'maya-session-9', at: 900 }, { capture: 'maya-session-9', open: 't1', at: -1 },
      { capture: id, open: 't1', at: 900 }, { capture: 'latest', open: 't1', at: 900 }, { glance: true, commit: 'no-such-commit' }]) await assert.rejects(read(request), JSON.stringify(request));
    assert.deepEqual(asked, []);
  });
});

test('the git store, no team file, and a store that answers no reads: the error is as before', { skip: !hasGit }, async () => {
  await project(async ({ read, store, dir }) => {
    const missing = () => assert.rejects(read({ capture: 'maya-session-9', glance: true }), (error: Error) => error.message === MISSING);
    const pinned = () => assert.rejects(read({ capture: 'maya-session-9', glance: true, at: 900 }), /^Error: Version 900 is not available: the ledger is at version \d+\.$/);
    await missing(); await pinned();
    for (const name of ['', 'git', 'mute']) { store(name); await missing(); await pinned(); }
    fs.writeFileSync(path.join(dir, 'wisdom-team.yaml'), 'version: 9\n');
    await missing();
    assert.deepEqual(asked, []);
  });
});

test('a store that has none, fails, hangs or is not installed: the same error, and why', { skip: !hasGit }, async () => {
  await project(async ({ read, store, dir, data }) => {
    store('shelf');
    const says = (words: string) => assert.rejects(read({ capture: 'maya-session-9', open: 't1' }), (error: Error) => error.message === `${MISSING} ${words}`);
    await says("The team's store (shelf) has none you can read either.");
    reply = async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:443'); };
    await says("The team's store (shelf) was asked too: connect ECONNREFUSED 10.0.0.5:443");
    reply = async () => ({ html: 'login' }) as unknown as string;
    await says("The team's store (shelf) was asked too: its answer is not text");

    let stopped = false;
    reply = (_, signal) => new Promise(() => { signal.addEventListener('abort', () => { stopped = true; }); });
    await assert.rejects(askStore(dir, { capture: 'maya-session-9', glance: true }, new Error(MISSING), MISSING, 50), /was asked too: no answer in 0\.05 seconds/);
    assert.equal(stopped, true, 'the store is told to stop');

    // The command prints it, on stderr, and fails.
    reply = async () => { throw new Error('sign in first'); };
    const command = () => new Promise<{ code: unknown; stdout: string; stderr: string }>(resolve => execFile(process.execPath,
      [fileURLToPath(new URL('../src/bin.js', import.meta.url)), 'open', 't3', '--capture', 'maya-session-9'], { cwd: dir, windowsHide: true, env: { ...process.env, WISDOM_DATA_DIR: data } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    const failed = await command();
    assert.equal(failed.code, 1);
    assert.ok(failed.stderr.includes(`${MISSING} The team's store (shelf) was asked too: sign in first`), failed.stderr);
    reply = async () => 't3 · session maya-ses\n\ncomplete · 1 line';
    const found = await command();
    assert.deepEqual([found.code, found.stdout], [0, "read from the team's store (shelf): this session is not on this machine\nt3 · session maya-ses\n\ncomplete · 1 line\n"]);

    store('elsewhere');
    await assert.rejects(read({ capture: 'maya-session-9', glance: true }), (error: Error) => error.message.startsWith(`${MISSING} The team's store was not asked: wisdom-team.yaml names store: elsewhere`));
  });
});
