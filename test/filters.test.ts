/** Read filters (policy 11.8, 11.10): opt-in, labelled, raw always reachable, failing loudly to
 * the default; company files only when trusted by their exact content. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { trustCommands } from '../src/team/gitrefs.js';
import { loadFilters } from '../src/read-filters/load.js';
import { applyFilters } from '../src/read-filters/apply.js';
import testFailures from '../src/read-filters/builtin/test-failures.js';
import type { Filter } from '../src/read-filters/types.js';
import type { Item } from '../src/session-model/session.js';
import { openSession, observeSession } from './session.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const passing = Array.from({ length: 24 }, (_, i) => `✔ case ${i + 1} (1.2ms)`);
const run = [...passing.slice(0, 12), '✖ adds (3ms)', '  AssertionError: 1 !== 2', ...passing.slice(12), 'ℹ tests 25', 'ℹ fail 1'].join('\n') + '\n';

/** One session with one turn: a Bash call that ran the tests (Claude Code's shape) and a short one. */
async function session(work: (read: (request: object) => Promise<string>, dataDir: string, id: string) => Promise<void>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-filters-')));
  const daemon = await startDaemon(path.join(root, '.wisdom'), 0);
  try {
    const c = daemon.connection;
    const { captureId: id } = await openSession(c, { harness: 'claude-code', sessionId: 'filters-1', workspaceRoot: root, source: null });
    const send = (body: Record<string, unknown>) => observeSession(c, id, { observationId: randomUUID(), ...body });
    await send({ type: 'input', data: { text: 'Run the tests.' } });
    await send({ type: 'tool_started', toolCallId: 'b', toolName: 'Bash', data: { input: { command: 'npm test' } } });
    await send({ type: 'tool_finished', toolCallId: 'b', toolName: 'Bash', isError: true, data: { response: { stdout: run, stderr: '', interrupted: false } } });
    await send({ type: 'tool_started', toolCallId: 'l', toolName: 'Bash', data: { input: { command: 'ls' } } });
    await send({ type: 'tool_finished', toolCallId: 'l', toolName: 'Bash', isError: false, data: { response: { stdout: '✔ one\n', stderr: '', interrupted: false } } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'One test fails.' } });
    await work(async request => (await call(c, '/ledger', request)).text as string, path.join(root, '.wisdom'), id);
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

test('filters: none named is the default reply; raw is too', async () => {
  await session(async (read, _, id) => {
    const plain = await read({ capture: id, open: 't1' });
    assert.equal(await read({ capture: id, open: 't1', raw: true }), plain);
    assert.match(plain, /✔ case 1 \(1\.2ms\)/);
    assert.doesNotMatch(plain, /filtered by|^filters  /m);
  });
});

test('filters: test-failures leaves out passing lines, says so, and names the way back', async () => {
  await session(async (read, _, id) => {
    const text = await read({ capture: id, open: 't1', filter: ['test-failures'] });
    assert.doesNotMatch(text, /✔ case/);
    assert.match(text, /✖ adds \(3ms\)\\n  AssertionError: 1 !== 2/);
    assert.match(text, /ℹ tests 25\\nℹ fail 1/);
    const lines = text.split('\n');
    assert.equal(lines[1], 'filters  test-failures · open t1 --raw for every item whole');
    assert.ok(lines.includes('    filtered by test-failures: 24 passing test lines · open t1/c1 --raw for all'));
    // A short output is left alone, unlabelled.
    assert.match(text, /✔ one/);
    assert.equal(lines.filter(line => line.includes('filtered by')).length, 1);
    // One call opened alone is filtered too; opened raw it is whole.
    assert.match(await read({ capture: id, open: 't1/c1', filter: ['test-failures'] }), /filtered by test-failures: 24 passing test lines · open t1\/c1 --raw for all/);
    assert.match(await read({ capture: id, open: 't1/c1', raw: true }), /✔ case 24/);
  });
});

test('filters: wrong requests say what to send', async () => {
  await session(async (read, _, id) => {
    await assert.rejects(read({ capture: id, open: 't1', filter: ['no-such'] }), /No filter is named no-such\. Built in: test-failures\./);
    await assert.rejects(read({ capture: id, glance: true, filter: ['test-failures'] }), /filter and raw go with open/);
    await assert.rejects(read({ capture: id, open: 't1', filter: ['test-failures'], raw: true }), /Send either filter or raw/);
    await assert.rejects(read({ capture: id, open: 't1', filter: ['Bad Name'] }), /not a filter name/);
  });
});

test('filters: a company file runs only when its exact content is trusted; one that throws leaves the item whole', async () => {
  await session(async (read, dataDir, id) => {
    const folder = path.join(dataDir, 'filters');
    fs.mkdirSync(folder, { recursive: true });
    const shout = `export default { name: 'shout', applies: item => item.kind === 'toolCall' && !!item.output,
  filter: item => ({ item: { ...item, output: { text: item.output.text.toUpperCase() } }, left: 'nothing; upper case' }) };\n`;
    fs.writeFileSync(path.join(folder, 'shout.mjs'), shout);
    const untrusted = await read({ capture: id, open: 't1', filter: ['shout'] });
    assert.match(untrusted, /^filter shout did not run: \.wisdom\/filters\/shout\.mjs is not trusted: read it, then run wisdom team trust$/m);
    assert.match(untrusted, /✔ case 1/);
    trustCommands(dataDir, [shout]);
    const trusted = await read({ capture: id, open: 't1', filter: ['shout'] });
    assert.match(trusted, /✔ CASE 1/);
    assert.match(trusted, /filtered by shout: nothing; upper case · open t1\/c1 --raw for all/);
    // Changed after trusting: it does not run.
    fs.writeFileSync(path.join(folder, 'shout.mjs'), shout.replace('toUpperCase', 'toLowerCase'));
    assert.match(await read({ capture: id, open: 't1', filter: ['shout'] }), /filter shout did not run: .* is not trusted/);
    // A trusted filter that throws: its item whole, and a line saying why.
    const boom = `export default { name: 'boom', applies: () => true, filter: () => { throw new Error('no idea'); } };\n`;
    fs.writeFileSync(path.join(folder, 'boom.mjs'), boom);
    trustCommands(dataDir, [boom]);
    const failed = await read({ capture: id, open: 't1', filter: ['boom'] });
    assert.match(failed, /filter boom failed: no idea; showing it whole/);
    assert.match(failed, /✔ case 1/);
    // A company file named like a built-in one: neither runs.
    const twin = `export default { name: 'test-failures', applies: () => false, filter: item => ({ item, left: '' }) };\n`;
    fs.writeFileSync(path.join(folder, 'test-failures.mjs'), twin);
    trustCommands(dataDir, [twin]);
    assert.match(await read({ capture: id, open: 't1', filter: ['test-failures'] }), /filter test-failures did not run: built in and \.wisdom\/filters\/test-failures\.mjs each have one by that name/);
  });
});

test('filters: paging keeps the filter in the continue request', async () => {
  await session(async (read, dataDir, id) => {
    // A filter that makes the output longer than one reply holds.
    const long = `export default { name: 'long', applies: item => item.kind === 'toolCall' && !!item.output,
  filter: item => ({ item: { ...item, output: { text: Array.from({ length: 2000 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(60)).join('\\n') } }, left: 'none; made longer' }) };\n`;
    fs.mkdirSync(path.join(dataDir, 'filters'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'filters', 'long.mjs'), long);
    trustCommands(dataDir, [long]);
    const first = await read({ capture: id, open: 't1', filter: ['long'] });
    const next = JSON.parse(/continue: (\{.*\})/.exec(first)![1]);
    assert.deepEqual(next.filter, ['long']);
    assert.match(await read(next), /line 1999/);
  });
});

test('filters: the team file switches filters on for every open; raw still reads whole', { skip: !hasGit }, async () => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-filters-team-')));
  try {
    execFileSync('git', ['init', '-q'], { cwd: project, windowsHide: true });
    fs.writeFileSync(path.join(project, 'wisdom-team.yaml'), 'version: 1\nrepoId: filters-team-1\nfilters:\n  on: [test-failures, missing-one]\n');
    const loaded = await loadFilters([], path.join(project, '.wisdom'), project);
    assert.deepEqual(loaded.filters.map(f => f.name), ['test-failures']);
    assert.deepEqual(loaded.notes, ['filter missing-one (switched on in wisdom-team.yaml) is not found, so it did not run']);
    assert.deepEqual(loaded.asked, []);
    fs.writeFileSync(path.join(project, 'wisdom-team.yaml'), 'version: 1\nrepoId: filters-team-1\nfilters:\n  files: [../outside.mjs]\n');
    assert.match((await loadFilters([], path.join(project, '.wisdom'), project)).notes[0], /filters\.files must be a list of \.mjs or \.js paths inside the repository/);
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
});

const tool = (text: string): Item => ({ kind: 'toolCall', id: 'c', at: 'now', toolCallId: 'c', name: 'Bash', status: 'ok', output: { text } });

test('applyFilters: only bodies change; a wrong answer leaves the item whole', () => {
  const sneaky: Filter = { name: 'sneaky', applies: () => true, filter: item => ({ item: { ...item, name: 'Other', output: { text: 'short' } } as Item, left: 'most of it' }) };
  const wrong: Filter = { name: 'wrong', applies: () => true, filter: item => ({ item: { ...item, id: 'other' }, left: 'x' }) };
  const result = applyFilters([tool('long')], [], [sneaky, wrong]);
  assert.deepEqual(result.bodies.get('c'), { output: { text: 'short' } });
  assert.deepEqual(result.labels.get('c'), ['filtered by sneaky: most of it', 'filter wrong failed: it did not return the same item; showing it whole']);
});

test('test-failures: plain text and JSON outputs, and short runs left alone', () => {
  const plain = testFailures.filter(tool(run), { items: [], links: [] });
  assert.equal(plain.left, '24 passing test lines');
  assert.equal(plain.item.kind === 'toolCall' && plain.item.output?.text, ['✖ adds (3ms)', '  AssertionError: 1 !== 2', 'ℹ tests 25', 'ℹ fail 1', ''].join('\n'));
  const json = testFailures.filter(tool(JSON.stringify({ stdout: run, stderr: '', interrupted: false }, null, 2)), { items: [], links: [] });
  assert.equal(json.left, '24 passing test lines');
  assert.deepEqual(JSON.parse(json.item.kind === 'toolCall' ? json.item.output!.text : ''), { stdout: '✖ adds (3ms)\n  AssertionError: 1 !== 2\nℹ tests 25\nℹ fail 1\n', stderr: '', interrupted: false });
  assert.equal(testFailures.filter(tool('✔ a\n✔ b\n'), { items: [], links: [] }).left, '');
  // pytest, TAP, Jest
  const mixed = [...Array.from({ length: 20 }, (_, i) => `tests/test_a.py::test_${i} PASSED [ ${i * 5}%]`), 'ok 1 - adds', 'PASS src/a.test.ts', '  ✓ works (2 ms)', 'FAILED tests/test_b.py::test_x'].join('\n');
  assert.equal(testFailures.filter(tool(mixed), { items: [], links: [] }).left, '23 passing test lines');
});
