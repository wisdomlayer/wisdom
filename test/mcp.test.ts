/** `wisdom mcp` as an agent runs it: a process, spoken to over stdin and stdout, by an agent on the
 * MCP revision of 2026-07-28 and by one on an earlier revision. The messages are written out here,
 * so a new version of the MCP library is checked against the protocol, not against itself. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { observeSession, openSession } from './session.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));

/** Sends the messages, waits for a reply to each that has an ID, then closes stdin. */
async function talk(data: string, messages: { id?: number; method: string; params?: unknown }[]): Promise<{ replies: Map<number, any>; code: number | null }> {
  const child = spawn(process.execPath, [bin, 'mcp', '--data', data], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const replies = new Map<number, any>(), expected = messages.filter(m => m.id !== undefined).length;
  const late = setTimeout(() => child.kill(), 30_000);
  let text = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    text += chunk;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
      const message = JSON.parse(text.slice(0, end)); // stdout holds nothing but messages
      text = text.slice(end + 1);
      assert.equal(message.jsonrpc, '2.0');
      replies.set(message.id, message);
    }
    if (replies.size === expected) child.stdin.end();
  });
  for (const message of messages) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const code = await new Promise<number | null>(resolve => child.once('exit', resolve));
  clearTimeout(late);
  return { replies, code };
}

test('wisdom mcp answers agents on the new and the earlier MCP revisions, and refuses a parameter it does not have', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-mcp-')));
  const workspace = path.join(root, 'project'), data = path.join(workspace, '.wisdom');
  fs.mkdirSync(workspace);
  const daemon = await startDaemon(data, 0);
  try {
    const { captureId } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'mcp-session', workspaceRoot: workspace, source: null });
    await observeSession(daemon.connection, captureId, { observationId: randomUUID(), type: 'input', data: { text: 'Keep this.' } });
    const expected = (await call(daemon.connection, '/ledger', { capture: captureId, open: 't1' })).text;

    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
    const requests = (extra: object) => [
      { id: 2, method: 'tools/list', params: { ...extra } },
      { id: 3, method: 'tools/call', params: { name: 'ledger', arguments: { capture: captureId, open: 't1' }, ...extra } },
      { id: 4, method: 'tools/call', params: { name: 'ledger', arguments: { glance: true, captures: captureId }, ...extra } },
    ];
    const [earlier, current] = await Promise.all([
      talk(data, [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
        { method: 'notifications/initialized' }, ...requests({})]),
      talk(data, [{ id: 1, method: 'server/discover', params: meta }, ...requests(meta)]),
    ]);
    assert.equal(earlier.replies.get(1).result.protocolVersion, '2025-06-18');
    assert.deepEqual(current.replies.get(1).result.supportedVersions, ['2026-07-28']);
    for (const { replies, code } of [earlier, current]) {
      assert.equal(code, 0, 'it ends when stdin does');
      const [tool, ...others] = replies.get(2).result.tools;
      assert.equal(tool.name, 'ledger'); assert.equal(others.length, 0);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.match(tool.inputSchema.properties.open.description, /A position from a glance/);
      assert.deepEqual(replies.get(3).result.content, [{ type: 'text', text: expected }]);
      const refused = replies.get(4).result;
      assert.equal(refused.isError, true); assert.match(refused.content[0].text, /Unrecognized key: "captures"/);
    }
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
