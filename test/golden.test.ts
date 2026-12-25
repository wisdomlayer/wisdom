/** The safety net for the enterprise preparation (design policy 11.9, step 0; 11.10): the default
 * replies agents and CI read (glance, open, --commit, the PR check, the Commits data) for one fixed
 * scenario, compared byte for byte with the files in test/golden/. Code moving under them must not
 * change one byte. Only what differs between runs (temporary paths, clock times, random IDs) is
 * replaced by a placeholder, and only here, in the comparison; never in the replies themselves.
 *
 * A reply that changed on purpose is a behaviour change: rewrite the files with
 * UPDATE_GOLDEN=1 npm test, and say why in the commit. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { prCheck } from '../src/team/team.js';
import { readFile, recordRef } from '../src/team/gitrefs.js';
import { draftShare, writeShare } from '../src/share/share.js';
import { answer, answerCommit, openSession as openShared, type ReadRequest } from '../src/library.js';
import { buildData } from '../src/visualizer/build.js';
import { fixture, input } from './visualizer-fixture.js';
import { openSession, observeSession } from './session.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
// Tests run from dist/test; the golden files stay in the source tree.
const GOLDEN = fileURLToPath(new URL('../../test/golden/', import.meta.url));
const UPDATE = process.env.UPDATE_GOLDEN === '1';

/** Fixed git dates, so every commit (the code's and Wisdom's own) gets the same sha each run. */
function fixedDates(): () => void {
  const keys = ['GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE'] as const;
  const before = keys.map(key => process.env[key]);
  for (const key of keys) process.env[key] = '2026-11-20T10:00:00Z';
  return () => keys.forEach((key, k) => { if (before[k] === undefined) delete process.env[key]; else process.env[key] = before[k]; });
}

/** What may differ between runs, as placeholders. Kept narrow on purpose: anything else that
 * moves is a real change. */
function normalize(text: string, roots: string[], named: [string, string][] = []): string {
  let out = text;
  // Exact values only (a commit's sha and its short forms), each by its own name.
  for (const [value, name] of named) for (const length of [40, 12, 8]) out = out.replaceAll(value.slice(0, length), `<${name}>`);
  for (const root of roots) {
    for (const form of new Set([root, root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\')])) out = out.replaceAll(form, '<root>');
  }
  return out
    // A path under a temporary folder reads the same on every system: Windows' separators as /.
    .replace(/<root>[^\s"'()]*/g, found => found.replaceAll('\\\\', '/').replaceAll('\\', '/'))
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<time>')
    .replace(/\d{4}-\d\d-\d\d \d\d:\d\dZ/g, '<time>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');
}

function golden(name: string, text: string, roots: string[], named: [string, string][] = []): void {
  const got = normalize(text, roots, named);
  const file = path.join(GOLDEN, `${name}.txt`);
  if (UPDATE) { fs.mkdirSync(GOLDEN, { recursive: true }); fs.writeFileSync(file, got); return; }
  assert.ok(fs.existsSync(file), `test/golden/${name}.txt is missing: write it with UPDATE_GOLDEN=1 on the code it should match`);
  assert.equal(got, fs.readFileSync(file, 'utf8'), `the default reply "${name}" changed (test/golden/${name}.txt)`);
}

async function until<T>(what: string, check: () => T | undefined, ms = 30_000): Promise<T> {
  for (let waited = 0; waited < ms; waited += 100) {
    const value = check();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const line = (entry: unknown) => JSON.stringify(entry) + '\n';

test('golden: the ledger\'s default replies for one fixed session and its commit', { skip: !hasGit }, async () => {
  // Real dates here: the watcher records only commits made while Wisdom runs. The two commits'
  // shas are named placeholders instead.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-golden-')));
  const dir = path.join(root, 'project'); fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'maya'); git('config', 'user.email', 'maya@example.com'); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\n');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\ntwo\n');
  git('add', '-A'); git('commit', '-q', '-m', 'start');
  const start = git('rev-parse', 'HEAD');
  const transcript = path.join(root, 'main.jsonl'); fs.writeFileSync(transcript, '');
  const daemon = await startDaemon(path.join(dir, '.wisdom'), 0);
  try {
    const c = daemon.connection;
    const { captureId: id } = await openSession(c, { harness: 'claude-code', sessionId: 'golden-session-1', workspaceRoot: dir, source: null });
    const send = (body: Record<string, unknown>) => observeSession(c, id, { observationId: randomUUID(), ...body });
    await send({ type: 'session_started', source: transcript, data: { sessionId: 'golden-session-1', source: transcript } });

    // Turn 1: thinking, a reply, a file written, a failing command with a side effect, a subagent.
    await send({ type: 'input', data: { text: 'Write a notes file, run the tests, and count the files.' } });
    fs.appendFileSync(transcript, line({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-20T10:00:01.000Z', thinkingDurationMs: 750,
      message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] } })
      + line({ type: 'assistant', uuid: 'a2', timestamp: '2026-11-20T10:00:02.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: "I'll **write** it first." }] } }));
    await send({ type: 'tool_started', toolCallId: 'w', toolName: 'Write', data: { input: { file_path: path.join(dir, 'notes.md'), content: '# Notes\n' } } });
    fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n');
    await send({ type: 'tool_finished', toolCallId: 'w', toolName: 'Write', isError: false, data: { response: { type: 'create' }, durationMs: 12 } });
    await send({ type: 'tool_started', toolCallId: 'b', toolName: 'Bash', data: { input: { command: 'npm test' } } });
    fs.writeFileSync(path.join(dir, 'test-output.log'), 'FAIL a.test.ts\n');
    await send({ type: 'tool_finished', toolCallId: 'b', toolName: 'Bash', isError: true,
      data: { response: { stdout: 'PASS b.test.ts\nFAIL a.test.ts\n  expected TWO, got two\nTests: 1 failed, 1 passed\n', stderr: '', interrupted: false }, durationMs: 340 } });
    await send({ type: 'tool_started', toolCallId: 'agent', toolName: 'Agent', data: { input: { description: 'count files' } } });
    await send({ type: 'subagent_started', agentId: 'kid', data: { agentType: 'Explore' } });
    await send({ type: 'tool_started', toolCallId: 'g', toolName: 'Glob', agentId: 'kid', data: { input: { pattern: '*' } } });
    await send({ type: 'tool_finished', toolCallId: 'g', toolName: 'Glob', agentId: 'kid', isError: false, data: { response: { filenames: ['a.ts', 'notes.md'] } } });
    await send({ type: 'subagent_stopped', agentId: 'kid', data: { agentType: 'Explore', lastAssistantMessage: 'Two files.' } });
    await send({ type: 'tool_finished', toolCallId: 'agent', toolName: 'Agent', isError: false, childAgentId: 'kid', data: { response: { content: 'Two files.' } } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Notes written; one test fails; two files.' } });

    // Turn 2: an edit that a commit then takes.
    await send({ type: 'input', data: { text: 'Make two say TWO.' } });
    await send({ type: 'tool_started', toolCallId: 'e', toolName: 'Edit', data: { input: { file_path: path.join(dir, 'a.ts'), old_string: 'two', new_string: 'TWO' } } });
    fs.writeFileSync(path.join(dir, 'a.ts'), 'one\nTWO\n');
    await send({ type: 'tool_finished', toolCallId: 'e', toolName: 'Edit', isError: false, data: { response: { filePath: path.join(dir, 'a.ts') }, durationMs: 5 } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Done.' } });
    git('add', 'a.ts'); git('commit', '-q', '-m', 'two says TWO');
    const sha = git('rev-parse', 'HEAD');
    await until('the commit record', () => readFile(dir, recordRef(sha), 'record.json') ? true : undefined);

    // A second, smaller session, for the list and the search.
    const { captureId: other } = await openSession(c, { harness: 'pi', sessionId: 'golden-session-2', workspaceRoot: dir, source: null });
    await observeSession(c, other, { observationId: randomUUID(), type: 'input', data: { text: 'What does two say now?' } });
    await observeSession(c, other, { observationId: randomUUID(), type: 'agent_settled', data: { lastAssistantMessage: 'It says TWO.' } });

    const read = async (request: object) => (await call(c, '/ledger', request)).text as string;
    const roots = [root, dir];
    const named: [string, string][] = [[sha, 'commit'], [start, 'start']];
    golden('glance-list', await read({ glance: true }), roots, named);
    golden('glance-session', await read({ glance: true, capture: id }), roots, named);
    golden('glance-search', await read({ glance: true, search: ['two'] }), roots, named);
    golden('open-turn-1', await read({ capture: id, open: 't1' }), roots, named);
    golden('open-call', await read({ capture: id, open: 't1/c2' }), roots, named);
    golden('open-turn-2', await read({ capture: id, open: 't2' }), roots, named);
    golden('glance-commit', await read({ glance: true, commit: sha }), roots, named);

    // The same replies from the session's share file, through the library. A share numbers its own
    // versions, and says it is a copy where a recording says how to resume it.
    const shared = path.join(root, 'golden.wisdom-share');
    writeShare(await draftShare(c, [id]), [], shared);
    const session = openShared(fs.readFileSync(shared));
    const version = / · version (\d+)/.exec(await read({ glance: true, capture: id }))![1];
    const asRecorded = async (request: ReadRequest) => (await answer(session, request)).replace(/ · version \d+/, ` · version ${version}`);
    golden('open-turn-1', await asRecorded({ open: 't1' }), roots, named);
    golden('open-call', await asRecorded({ open: 't1/c2' }), roots, named);
    golden('open-turn-2', await asRecorded({ open: 't2' }), roots, named);
    golden('glance-session', (await asRecorded({ glance: true })).replace(/^shared copy from .*$/m, `resume with: claude --resume ${id} (in ${dir})`), roots, named);

    // And the commit, from its stored record alone, with no repository. It says so in its last lines,
    // and leaves out the plain guide a project in local mode builds.
    const record = readFile(dir, recordRef(sha), 'record.json');
    const alone = await answerCommit({ glance: true, commit: sha }, { record: () => record, session: () => session });
    const kept = fs.readFileSync(path.join(GOLDEN, 'glance-commit.txt'), 'utf8').split('\n\nguide · ')[0].replace(/ · version \d+/, '');
    assert.equal(normalize(alone, roots, named).split('\n\nread from the record and links given')[0], kept);
    session.close();
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('golden: the Commits builder\'s data and the PR check for the Commits test repository', { skip: !hasGit }, async () => {
  const restore = fixedDates();
  try {
    const f = fixture();
    const roots = [f.dir];
    const files = buildData({ ...input(f.dir, 'team'), now: new Date('2026-11-21T10:00:00Z') });
    const sorted = Object.fromEntries([...files.entries()].sort(([a], [b]) => a.localeCompare(b)));
    golden('commits-data', JSON.stringify(sorted, null, 2) + '\n', roots);

    // The PR check, against a team remote holding the fixture's records and links.
    const remote = path.join(path.dirname(f.dir), `${path.basename(f.dir)}-remote.git`);
    roots.push(remote);
    execFileSync('git', ['init', '-q', '--bare', remote], { windowsHide: true });
    fs.writeFileSync(path.join(f.dir, 'wisdom-team.yaml'), 'version: 1\nrepoId: golden-repo-id\n');
    execFileSync('git', ['push', '-q', remote, 'refs/wisdom/records/*:refs/wisdom/golden-repo-id/records/*', 'refs/wisdom/links/*:refs/wisdom/golden-repo-id/links/*'],
      { cwd: f.dir, windowsHide: true, stdio: 'pipe' });
    golden('check-main', (await prCheck(f.dir, `${f.teamOn}..main`, remote)).text, roots);
    golden('check-branch', (await prCheck(f.dir, 'main..feat/x', remote)).text, roots);
    fs.rmSync(remote, { recursive: true, force: true });
    fs.rmSync(f.dir, { recursive: true, force: true });
  } finally { restore(); }
});
