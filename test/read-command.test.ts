/** wisdom glance and open have a short way in (src/read-command.ts). It must say exactly what the
 * full command line says, for a good command and for a mistaken one. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { quickRead } from '../src/read-command.js';
import { openSession, observeSession } from './session.js';

const entry = (name: string) => fileURLToPath(new URL(`../src/${name}.js`, import.meta.url));

function run(file: string, args: string[], cwd: string): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile(process.execPath, [file, ...args], { cwd, windowsHide: true, env: { ...process.env, WISDOM_DATA_DIR: '' } },
    (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
}

test('glance and open say the same through the installed command and the full command line', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-read-')));
  const data = path.join(root, '.wisdom'); fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'wisdom.json'), JSON.stringify({ project: root }));
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-none-')));
  const daemon = await startDaemon(data, 0);
  try {
    const { captureId: id } = await openSession(daemon.connection, { harness: 'claude-code', sessionId: 'read-session-1', workspaceRoot: root, source: null });
    const send = (body: Record<string, unknown>) => observeSession(daemon.connection, id, { observationId: randomUUID(), ...body });
    await send({ type: 'input', data: { text: 'Please open the walrus file.' } });
    await send({ type: 'tool_started', toolCallId: 'b', toolName: 'Bash', data: { input: { command: 'npm test' } } });
    await send({ type: 'tool_finished', toolCallId: 'b', toolName: 'Bash', isError: false, data: { response: { stdout: 'ok' } } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Opened.' } });

    const good = [['glance'], ['glance', 'latest'], ['glance', id.slice(0, 10)], ['open', 't1', '--capture', 'latest'], ['open', 't1/c1', '--capture', id],
      ['open', 't1', '--capture', 'latest', '--raw'], ['open', 't1', '--capture', 'latest', '--filter', 'test-failures'],
      ['glance', '--search', 'walrus', '--search', 'open'], ['--cwd', root, 'glance', 'latest'], ['glance', '--data', data]];
    const bad = [['open'], ['open', 't9', '--capture', 'latest'], ['open', 't1'], ['glance', 'nothing-here'], ['glance', '--from', 'x'], ['glance', '--port', '1'],
      ['glance', '--nonsense'], ['glance', 'a', 'b'], ['open', 't1', '--search', 'x'], ['glance', '--', 'x'], ['glance', '--commit', 'HEAD', '--since', '2026-01-01']];
    const compare = async (args: string[], cwd: string, code: number) => {
      const [short, full] = await Promise.all([run(entry('bin'), args, cwd), run(entry('cli'), args, cwd)]);
      assert.deepEqual(short, full, args.join(' '));
      assert.equal(short.code, code, `${args.join(' ')}: ${short.stderr}`);
    };
    const jobs = [...good.map(args => () => compare(args, root, 0)), ...bad.map(args => () => compare(args, root, 1)), () => compare(['glance'], elsewhere, 1)];
    await Promise.all(Array.from({ length: 4 }, async () => { for (let job = jobs.pop(); job; job = jobs.pop()) await job(); }));
  } finally { await daemon.close(); }
});

test('the short way leaves every other command, and every mistake, to the full command line', async () => {
  for (const args of [[], ['--help'], ['--version'], ['daemon', 'status'], ['ask', 'codex', 'open the file'], ['handoff', 'codex', 'open'], ['glance', '--help'],
    ['glance', '--nonsense'], ['glance', 'a', 'b'], ['open', '--', 't1'], ['view', 'glance']]) assert.equal(await quickRead(args), false, args.join(' '));
});
