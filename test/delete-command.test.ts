import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call } from '../src/service/client.js';
import { startDaemon, type Connection } from '../src/service/daemon.js';
import { marker } from '../src/core/paths.js';
import { commandLine, dayStart, deleteCommand, type DeleteAsk } from '../src/sessions/delete.js';
import { unattended, type Asker, type SetupIO } from '../src/setup/setup.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-delete-cmd-')));
  const data = path.join(root, '.wisdom');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, marker), JSON.stringify({ project: root }));
  return { root, data };
}

const send = (c: Connection, cwd: string, sessionId: string, type: string, text?: string) => call(c, '/observe',
  { harness: 'pi', cwd, observation: { observationId: randomUUID(), sessionId, type, ...(text ? { data: { text } } : {}) } });

/** Three finished sessions (two with a turn, one empty) and one still recording. */
async function sessions(c: Connection, root: string) {
  for (const id of ['aaaaaaaa-done', 'bbbbbbbb-done']) { await send(c, root, id, 'input', `work in ${id}`); await send(c, root, id, 'session_ended'); }
  await send(c, root, 'cccccccc-empty', 'session_started'); await send(c, root, 'cccccccc-empty', 'session_ended');
  await send(c, root, 'dddddddd-live', 'input', 'still going');
}

const ids = async (c: Connection) => ((await call(c, '/view', { view: 'projects' })).projects.length
  ? (await call(c, '/view', { view: 'project', workspaceRoot: (await call(c, '/view', { view: 'projects' })).projects[0].workspaceRoot })).sessions.map((s: any) => s.captureId).sort()
  : []);

/** What the command says, and an answer for its question (undefined: no one to ask). */
function io(answer?: boolean): SetupIO & { lines: string[]; asked: number } {
  const lines: string[] = [];
  const state = { lines, asked: 0, say: (line: string) => { lines.push(line); } } as SetupIO & { lines: string[]; asked: number };
  state.ask = answer === undefined ? unattended : { yes: async () => { state.asked++; return answer; }, choose: async () => undefined } as Asker;
  return state;
}

async function withProject(run: (c: Connection, root: string) => Promise<void>) {
  const { root, data } = project();
  const daemon = await startDaemon(data, 0);
  try { await sessions(daemon.connection, root); await run(daemon.connection, root); }
  finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

const ask = (extra: Partial<DeleteAsk>): DeleteAsk => ({ names: [], ...extra });

test('manual mode: --yes is refused and no one to ask deletes nothing; a person\'s yes deletes, after the list', async () => {
  await withProject(async c => {
    const before = await ids(c);
    const refused = io();
    assert.equal(await deleteCommand(c, ask({ names: ['aaaaaaaa'], yes: true }), false, refused), 1);
    assert.match(refused.lines.join('\n'), /aaaaaaaa-done {2}pi, 1 turn, last active/);
    assert.match(refused.lines.at(-1)!, /^Nothing deleted: --yes counts only with agents: trusted in wisdom\.yaml\. .* a person confirms at a terminal: wisdom delete aaaaaaaa$/);
    const nobody = io();
    assert.equal(await deleteCommand(c, ask({ names: ['aaaaaaaa'] }), false, nobody), 1);
    assert.match(nobody.lines.join('\n'), /Nothing deleted: deleting needs a yes from a person at a terminal\. Run there: wisdom delete aaaaaaaa/);
    const no = io(false);
    assert.equal(await deleteCommand(c, ask({ names: ['aaaaaaaa'] }), false, no), 0);
    assert.equal(no.asked, 1);
    assert.deepEqual(await ids(c), before, 'nothing deleted yet');

    const yes = io(true);
    assert.equal(await deleteCommand(c, ask({ names: ['aaaaaaaa', 'bbbbbbbb'] }), false, yes), 0);
    assert.match(yes.lines.join('\n'), /2 sessions, .*: to delete from this machine for good\. This project stays connected\./);
    assert.equal(yes.lines.at(-1), 'Deleted 2 sessions.');
    assert.deepEqual(await ids(c), ['cccccccc-empty', 'dddddddd-live']);
  });
});

test('trusted mode: --yes confirms, said in the output; a session still recording is refused by name', async () => {
  await withProject(async c => {
    const out = io();
    assert.equal(await deleteCommand(c, ask({ names: ['aaaaaaaa', 'dddddddd'], yes: true }), true, out), 1, 'one of them was refused');
    const text = out.lines.join('\n');
    assert.match(text, /dddddddd-live {2}still recording: not deleted/);
    assert.match(text, /Confirmed with --yes, as agents: trusted in wisdom\.yaml allows\./);
    assert.match(text, /Deleted 1 session\./);
    assert.deepEqual(await ids(c), ['bbbbbbbb-done', 'cccccccc-empty', 'dddddddd-live']);
  });
});

test('selectors: --empty, --before and --all narrow each other and leave out sessions still recording; --preview deletes nothing', async () => {
  await withProject(async c => {
    const preview = io();
    assert.equal(await deleteCommand(c, ask({ all: true, preview: true }), true, preview), 0);
    const listed = preview.lines.join('\n');
    assert.match(listed, /\(1 session still recording, left out\)/);
    assert.match(listed, /3 sessions, .*: would go from this machine for good/);
    assert.equal((await ids(c)).length, 4);

    const old = io();
    assert.equal(await deleteCommand(c, ask({ before: '2000-01-01', yes: true }), true, old), 0);
    assert.match(old.lines.join('\n'), /Nothing to delete\./);

    const empty = io();
    const tomorrow = new Date(Date.now() + 86_400_000);
    const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
    assert.equal(await deleteCommand(c, ask({ empty: true, before: day, yes: true }), true, empty), 0);
    assert.match(empty.lines.join('\n'), /cccccccc-empty {2}pi, 0 turns/);
    assert.deepEqual(await ids(c), ['aaaaaaaa-done', 'bbbbbbbb-done', 'dddddddd-live']);
  });
});

test('names and selectors do not mix; shares, unknown names and --pushed outside team mode are refused with what to do', async () => {
  await withProject(async c => {
    await assert.rejects(deleteCommand(c, ask({ names: ['aaaaaaaa'], all: true }), true, io()), /not both/);
    await assert.rejects(deleteCommand(c, ask({}), true, io()), /^Error: Use: wisdom delete/);
    await assert.rejects(deleteCommand(c, ask({ names: ['zzzzzzzz'] }), true, io()), /No recorded session matches zzzzzzzz/);
    await assert.rejects(deleteCommand(c, ask({ pushed: true }), true, io()), /no wisdom-team\.yaml|local mode/);
    assert.equal((await ids(c)).length, 4);
  });
});

test('--before takes a calendar day only; the refusal repeats the command as asked', () => {
  assert.throws(() => dayStart('2026-02-30'), /not a day of the calendar/);
  assert.throws(() => dayStart('yesterday'), /not a day of the calendar/);
  assert.equal(dayStart('2026-03-01'), new Date(2026, 2, 1).toISOString());
  assert.equal(commandLine({ names: [], empty: true, before: '2026-01-01', agentCopy: true }), 'wisdom delete --empty --before 2026-01-01 --agent-copy');
});

test('CLI: wisdom delete keeps the project connected; flags that do not belong are refused', () => {
  const { root, data } = project();
  try {
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args, '--port', '0'], { cwd: root, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } });
    const mixed = spawnSync(process.execPath, [bin, 'delete', '--preview', '--yes'], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, CI: '1' } });
    assert.equal(mixed.status, 1);
    assert.match(mixed.stderr, /--preview deletes nothing, so it takes no --yes/);
    const none = run('delete', '--all', '--preview');
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /Nothing to delete\./);
    assert.ok(fs.existsSync(data));
    assert.match(spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' }).stdout, /wisdom delete <session>\.\.\. {6}Delete these sessions/);
  } finally {
    spawnSync(process.execPath, [bin, 'daemon', 'stop'], { cwd: root, windowsHide: true });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
