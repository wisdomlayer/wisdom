/** `wisdom team clean` (issue 63, policy 5.42): teammates' fetched sessions behind finished work go
 * from this machine, and only from it; run on the git remote and on a store that is not git. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { recorderId, writePolicy } from '../src/team/gitrefs.js';
import { recordCommit } from '../src/team/githooks.js';
import { writeLink } from '../src/team/links.js';
import { registerStore, teamRemote } from '../src/team/team-store/index.js';
import { gitRemote } from '../src/team/team-store/git-remote.js';
import { commitData } from '../src/commit-data/index.js';
import { MemoryTeam, memoryRemote } from './memory-remote.js';
import { observeSession, openSession } from './session.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const obs = (type: string, extra: Record<string, unknown> = {}) => ({ observationId: randomUUID(), type, ...extra });

function person(root: string, name: string, origin: string, clone: boolean) {
  const dir = path.join(root, name);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (clone) execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir], { windowsHide: true });
  else { fs.mkdirSync(dir); git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', origin); }
  git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\nwisdom.yaml\n');
  const real = fs.realpathSync(dir);
  return { dir: real, data: path.join(real, '.wisdom'), git };
}

async function scenario(kind: 'git' | 'memory') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wisdom-clean-${kind}-`)));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const team = new MemoryTeam();
  let down = false;
  registerStore('proof', (project, policy, name) => {
    const inner = kind === 'git' ? gitRemote(project, name ?? 'origin', policy.repoId) : memoryRemote(team, project, name ?? 'memory');
    return { ...inner, index: async () => { if (down) throw new Error('Cannot reach the store.'); return inner.index(); } };
  });
  const alice = person(root, 'alice', origin, false);
  fs.writeFileSync(path.join(alice.dir, 'start.ts'), 'start\n');
  const { file } = writePolicy(alice.dir);
  fs.writeFileSync(file, stringify({ ...parse(fs.readFileSync(file, 'utf8')), store: 'proof' }));
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', 'origin', 'main');
  const base = alice.git('rev-parse', 'HEAD');
  const daemon = await startDaemon(alice.data, 0);
  let bobDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    // Two sessions of Alice's: `one` works on feat/a and feat/b, `two` on feat/a alone.
    const change = async (sessionId: string, name: string) => {
      const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId, workspaceRoot: alice.dir, source: null });
      const send = (o: unknown) => observeSession(daemon.connection, id, o);
      await send(obs('input', { data: { text: `Write ${name}.` } }));
      await send(obs('tool_started', { toolCallId: name, toolName: 'edit', data: { input: { path: name } } }));
      fs.writeFileSync(path.join(alice.dir, name), `${name}\n`);
      await send(obs('tool_finished', { toolCallId: name, toolName: 'edit', isError: false, data: { content: 'ok' } }));
      for (let i = 0; !new RegExp(`changed .*${name}`).test((await call(daemon.connection, '/ledger', { glance: true, capture: id })).text); i++) {
        assert(i < 300, `the change to ${name} was recorded`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      alice.git('add', name); alice.git('commit', '-q', '-m', name);
      const sha = alice.git('rev-parse', 'HEAD');
      assert.deepEqual(recordCommit(alice.data, sha).sessions.map(s => s.id), [sessionId]);
      return sha;
    };
    const push = async (branch: string) => { alice.git('push', '-q', '--no-verify', 'origin', branch); await call(daemon.connection, '/team', { action: 'push' }); };
    alice.git('checkout', '-q', '-b', 'feat/a');
    await change('session-one', 'a1.ts'); await change('session-two', 'a2.ts');
    await push('feat/a');
    alice.git('checkout', '-q', '-b', 'feat/b', base);
    const b = await change('session-one', 'b.ts');
    await push('feat/b');
    const me = recorderId(alice.data), one = `${me}/session-one`, two = `${me}/session-two`;

    const bob = person(root, 'bob', origin, true);
    bob.git('branch', 'feat/a', 'origin/feat/a'); bob.git('branch', 'feat/b', 'origin/feat/b');
    const { connection } = bobDaemon = await startDaemon(bob.data, 0);
    const fetch = async () => (await call(connection, '/team', { action: 'fetch' })).imported.sort();
    const clean = (work: string, extra: Record<string, unknown> = { sessions: [one, two] }) => call(connection, '/team', { action: 'clean', work, ...extra });
    const keys = (result: any) => result.sessions.map((s: { key: string }) => s.key).sort();
    const folders = () => fs.readdirSync(path.join(bob.data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory()).length;
    const here = () => ({ refs: [...commitData(bob.dir).sessions.list('team').keys()].sort(),
      imports: Object.keys(JSON.parse(fs.readFileSync(path.join(bob.data, 'team-imports.json'), 'utf8'))).sort(), folders: folders() });
    const both = { refs: [one, two].sort(), imports: [one, two].sort(), folders: 2 };
    assert.deepEqual(await fetch(), both.refs);

    // A preview removes nothing. A session feat/b still needs stays, said with the branch.
    const preview = await clean('feat/a', { preview: true });
    assert.deepEqual(keys(preview), [two]);
    assert.deepEqual(preview.kept, [{ key: one, why: 'feat/b still needs it' }]);
    assert.deepEqual(here(), both);
    // Never more than was listed, and never without a list.
    assert.deepEqual(keys(await clean('feat/a', { sessions: [] })), []);
    await assert.rejects(clean('feat/a', {}), /the keys its preview listed/);
    // With no answer from the store, and when the store lost it, the copy stays.
    down = true;
    await assert.rejects(clean('feat/a'), /Nothing was removed: only the team's store can say.*Cannot reach the store/);
    down = false;
    assert.deepEqual(here(), both);
    const store = await teamRemote(alice.dir, parse(fs.readFileSync(file, 'utf8')));
    const version = (await store.index()).get({ kind: 'session', id: two })!;
    await store.send([], [{ kind: 'session', id: two }]);
    const last = await clean('feat/a');
    assert.deepEqual(keys(last), []);
    assert.match(last.kept.find((k: { key: string }) => k.key === two).why, /may be the last copy/);
    await store.send([{ kind: 'session', id: two, version }]);
    assert.deepEqual(here(), both);

    // It goes whole: ref, line and folder. The records stay, the steps read as not fetched, a share
    // made of it stays, and the team keeps it. The next fetch brings it back.
    const shareFile = path.join(root, 'two.wisdom-share');
    fs.writeFileSync(shareFile, commitData(bob.dir).sessions.file(version, 'session.wisdom-share')!);
    const records = [...commitData(bob.dir).records.known().keys()].sort();
    const share = (await call(connection, '/import', { file: shareFile })).sessions[0].share;
    const tip = bob.git('rev-parse', 'feat/a');
    assert.doesNotMatch((await call(connection, '/ledger', { glance: true, commit: tip })).text, /not fetched/);
    assert.deepEqual(keys(await clean('feat/a')), [two]);
    assert.deepEqual(here(), { refs: [one], imports: [one], folders: 2 }, 'the share\'s folder and session one\'s');
    assert.match((await call(connection, '/ledger', { glance: true, capture: share })).text, /session-two/);
    assert.deepEqual([...commitData(bob.dir).records.known().keys()].sort(), records);
    assert.match((await call(connection, '/ledger', { glance: true, commit: tip })).text, /not fetched/);
    assert.equal((await store.index()).has({ kind: 'session', id: two }), true);
    assert.deepEqual(await fetch(), [two]);
    assert.doesNotMatch((await call(connection, '/ledger', { glance: true, commit: tip })).text, /not fetched/);

    // Merged with a merge commit, unpulled here: the branch still stands for its own commits, and
    // once it is deleted the merge commit does.
    alice.git('checkout', '-q', 'main'); alice.git('merge', '-q', '--no-ff', '-m', 'merge a', 'feat/a');
    const merge = alice.git('rev-parse', 'HEAD');
    alice.git('push', '-q', '--no-verify', 'origin', 'main');
    bob.git('fetch', '-q', 'origin');
    assert.deepEqual(keys(await clean('feat/a', { preview: true })), [two]);
    bob.git('pull', '-q', '--ff-only', 'origin', 'main'); bob.git('branch', '-q', '-D', 'feat/a');
    assert.deepEqual(keys(await clean(merge, { preview: true })), [two]);

    // Squashed: the commit on main leads through its link to the branch's record, and the branch
    // left here is finished work, which keeps nothing.
    alice.git('merge', '-q', '--squash', 'feat/b'); alice.git('commit', '-q', '-m', 'b (#2)');
    const squash = alice.git('rev-parse', 'HEAD');
    writeLink(alice.dir, { commit: squash, from: [b], how: 'squash-merge', basis: 'github', writer: 'test' });
    await push('main');
    bob.git('pull', '-q', '--ff-only', 'origin', 'main');
    await fetch();
    assert.deepEqual(keys(await clean(merge, { preview: true })), [one, two].sort());
    assert.deepEqual(keys(await clean(squash)), [one]);

    // What cannot be meant is refused, saying what to name instead.
    bob.git('branch', 'forwarded', 'main');
    await assert.rejects(clean('forwarded'), /no commits of its own.*Name one of its commits/);
    await assert.rejects(clean('main'), /the branch work is merged into/);
    await assert.rejects(clean('no-such'), /No branch or commit here is called "no-such"/);
    // One's own recordings are never listed, whatever branch they made.
    assert.deepEqual(await call(daemon.connection, '/team', { action: 'clean', work: 'feat/a', preview: true }), { sessions: [], kept: [], notRemoved: 0 });
  } finally {
    await bobDaemon?.close();
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('team clean takes fetched sessions behind finished work off this machine, and a fetch brings them back: git remote', { skip: !hasGit }, () => scenario('git'));
test('team clean, the same on a store that is not git', { skip: !hasGit }, () => scenario('memory'));

test('CLI: wisdom team clean lists, and in manual mode removes nothing without a person', { skip: !hasGit }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-clean-cli-')));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const bob = person(root, 'bob', origin, false);
  const { policy } = writePolicy(bob.dir);
  bob.git('add', '-A'); bob.git('commit', '-q', '-m', 'start'); bob.git('push', '-q', 'origin', 'main');
  bob.git('checkout', '-q', '-b', 'feat/x'); bob.git('commit', '-q', '--allow-empty', '-m', 'x');
  const sha = bob.git('rev-parse', 'HEAD');
  const daemon = await startDaemon(bob.data, 0);
  fs.writeFileSync(path.join(bob.data, 'wisdom.json'), '{}');
  try {
    // A teammate's session as a fetch leaves it, behind a commit of feat/x.
    const data = commitData(bob.dir), key = 'alice-recorder/session-x';
    const version = data.sessions.write({ 'session.wisdom-share': Buffer.from('x'), 'meta.json': JSON.stringify({ harness: 'pi', startedAt: '2026-12-20T10:00:00Z' }) }, 'test');
    data.sessions.set('team', key, version);
    bob.git('push', '-q', '--no-verify', 'origin', `${version}:refs/wisdom/${policy.repoId}/sessions/${key}`);
    data.records.put(sha, JSON.stringify({ kind: 'wisdom-commit-record', version: 1, commit: { sha }, steps: [], files: [], sessions: [{ id: 'session-x', harness: 'pi', recorder: 'alice-recorder', positions: [] }] }), 'test');
    // Asynchronous: the daemon the command asks runs in this process.
    const { spawn } = await import('node:child_process');
    const run = (...args: string[]) => new Promise<{ code: number | null; out: string }>(resolve => {
      const child = spawn(process.execPath, [bin, 'team', 'clean', ...args], { cwd: bob.dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', part => out += part); child.stderr.on('data', part => out += part);
      child.on('close', code => resolve({ code, out }));
    });
    const held = () => data.sessions.version('team', key) === version;
    const preview = await run('feat/x', '--preview');
    assert.equal(preview.code, 0, preview.out);
    assert.match(preview.out, /alice-recorder\/session-x {2}a teammate's, pi, started 2026-12-20/);
    assert.match(preview.out, /1 teammate's session behind feat\/x would go from this machine only\./);
    for (const args of [['feat/x'], ['feat/x', '--yes']]) {
      const refused = await run(...args);
      assert.equal(refused.code, 1, refused.out);
      assert.match(refused.out, /Nothing deleted.*wisdom team clean feat\/x/);
      assert.equal(held(), true);
    }
    assert.match((await run()).out, /Use: wisdom team clean <branch\|commit>/);
    fs.writeFileSync(path.join(bob.dir, 'wisdom.yaml'), 'agents: trusted\n');
    const done = await run('feat/x', '--yes');
    assert.equal(done.code, 0, done.out);
    assert.match(done.out, /Confirmed with --yes.*\n?Removed 1 teammate copy from this machine\./);
    assert.equal(held(), false);
    assert.match((await run('feat/x')).out, /No teammate's session behind feat\/x is on this machine\./);
  } finally {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
