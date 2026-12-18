import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../src/service/daemon.js';
import { diagnose } from '../src/setup/doctor.js';
import { HOOKS, hookStates, installHooks, removeHooks } from '../src/team/githooks.js';
import { readPolicy, recordRef, refExists, writePolicy } from '../src/team/gitrefs.js';
import { repairHooks } from '../src/team/hookrepair.js';
import { disconnectedFile, marker } from '../src/core/paths.js';
import { observeSession, openSession } from './session.js';

// Issues #10 and #13: a team project whose git hooks are missing or not working here.
const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const absent = { claude: 'wisdom-test-no-such-harness', codex: 'wisdom-test-no-such-harness', pi: () => undefined };

function person(root: string, name: string, origin?: string) {
  const dir = path.join(root, name);
  if (origin) execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir], { windowsHide: true, stdio: 'ignore' });
  else fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!origin) git('init', '-q', '-b', 'main');
  git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\n');
  const real = fs.realpathSync(dir), data = path.join(real, '.wisdom');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, marker), JSON.stringify({ project: real }));
  return { dir: real, data, git };
}
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-hooks-')));
const stateOf = (me: { dir: string; data: string }, name: string) => hookStates(me.dir, me.data).find(hook => hook.name === name)!.state;
const doctor = async (data: string) => (await diagnose(data, absent)).find(check => check.name === 'Git hooks');

test('doctor names each missing hook and what it costs, and is quiet in local mode', { skip: !hasGit }, async () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    assert.equal(await doctor(me.data), undefined, 'local mode needs no hooks');
    writePolicy(me.dir);
    const none = await doctor(me.data);
    assert.equal(none?.level, 'problem');
    assert.equal(none?.fix, 'wisdom connect');
    for (const name of HOOKS) assert.match(none!.detail, new RegExp(name));
    installHooks(me.dir, me.data);
    assert.equal((await doctor(me.data))?.level, 'ok');
    const costs = { 'prepare-commit-msg': /no Wisdom-Record line/, 'post-commit': /no guide/, 'post-rewrite': /not linked/, 'pre-push': /not sent to the team/ };
    for (const name of HOOKS) {
      fs.rmSync(path.join(me.dir, '.git', 'hooks', name));
      const check = await doctor(me.data);
      assert.equal(check?.level, 'problem');
      assert.match(check!.detail, new RegExp(`^${name} missing, so`));
      assert.match(check!.detail, costs[name]);
      for (const other of HOOKS) if (other !== name) assert.doesNotMatch(check!.detail, costs[other]);
      installHooks(me.dir, me.data);
    }
    removeHooks(me.dir);
    assert.equal((await doctor(me.data))?.level, 'problem', 'turned off is a problem too');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a hook that is there but cannot do its work counts as broken; one that works another way does not', { skip: !hasGit }, () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    writePolicy(me.dir);
    const file = path.join(me.dir, '.git', 'hooks', 'pre-push');
    const change = (edit: (text: string) => string) => { installHooks(me.dir, me.data); fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8'))); return stateOf(me, 'pre-push'); };
    const slash = (text: string) => text.replaceAll('\\', '/');
    const node = slash(process.execPath), gone = slash(path.join(root, 'gone'));
    assert.equal(change(text => text), 'ok');
    assert.equal(change(text => text.replaceAll('\n', '\r\n')), 'ok');
    // beta.2's pre-push did not hand git's list on.
    assert.equal(change(text => text.replace('input=$(cat)\n', '').replace(`printf '%s\\n' "$input" | "${node}"`, `"${node}"`)), 'broken');
    assert.equal(change(text => text.replace(`"${node}"`, `"${gone}"`)), 'broken');
    assert.equal(change(text => text.replace(slash(bin), gone)), 'broken');
    assert.equal(change(text => text.replace(slash(me.data), gone)), 'broken');
    assert.equal(change(text => text.split('\n').map(line => line.includes('githook') ? `# ${line}` : line).join('\n')), 'broken');
    assert.equal(change(() => '#!/bin/sh\necho mine\n'), 'missing');
    const otherNode = path.join(root, 'node-other'); fs.writeFileSync(otherNode, '');
    assert.equal(change(text => text.replace(`"${node}"`, `"${slash(otherNode)}"`)), 'ok', 'another Node that exists');
    const otherCopy = path.join(root, 'bin.js'); fs.writeFileSync(otherCopy, '');
    assert.equal(change(text => text.replace(slash(bin), slash(otherCopy))), 'other');
    if (process.platform !== 'win32') { installHooks(me.dir, me.data); fs.chmodSync(file, 0o644); assert.equal(stateOf(me, 'pre-push'), 'broken'); }

    // A folder the repository tracks: the line Wisdom printed, in the person's own hook.
    installHooks(me.dir, me.data);
    const line = fs.readFileSync(path.join(me.dir, '.git', 'hooks', 'post-commit'), 'utf8').split('\n').find(text => text.includes('githook'))!;
    fs.mkdirSync(path.join(me.dir, '.husky'));
    fs.writeFileSync(path.join(me.dir, '.husky', 'post-commit'), `#!/bin/sh\nnpm test\n${line}\n`, { mode: 0o755 });
    me.git('add', '.husky'); me.git('config', 'core.hooksPath', '.husky');
    assert.equal(stateOf(me, 'post-commit'), 'ok');
    assert.equal(stateOf(me, 'pre-push'), 'missing');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('in a team project, missing hooks are put back and said in one line; never in local mode or after disconnect', { skip: !hasGit }, () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    assert.equal(repairHooks(me.dir, me.data), undefined, 'local mode: nothing');
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'missing'), 'local mode: no hooks written');

    writePolicy(me.dir);
    assert.match(repairHooks(me.dir, me.data)!, /^Wisdom's git hooks were missing or out of date here \(prepare-commit-msg, post-commit, post-rewrite, pre-push\), so they are set up again in .*: this is a team project \(wisdom-team\.yaml\)\.$/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'ok'));
    assert.equal(repairHooks(me.dir, me.data), undefined, 'nothing to say once they work');

    // Only post-rewrite missing (an upgrade): that one is named.
    fs.rmSync(path.join(me.dir, '.git', 'hooks', 'post-rewrite'));
    assert.match(repairHooks(me.dir, me.data)!, /\(post-rewrite\)/);
    assert.equal(stateOf(me, 'post-rewrite'), 'ok');

    // Disconnected on purpose: left out.
    removeHooks(me.dir);
    fs.writeFileSync(disconnectedFile(me.data), '{}');
    assert.equal(repairHooks(me.dir, me.data), undefined);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'missing'));
    fs.rmSync(disconnectedFile(me.data));

    // A team file nobody can read never stops a command.
    fs.writeFileSync(path.join(me.dir, 'wisdom-team.yaml'), 'version: [');
    assert.equal(repairHooks(me.dir, me.data), undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('any command puts the hooks back, team hooks is gone, disconnect takes them out and keeps them out, connect brings them back', { skip: !hasGit }, () => {
  const root = temp();
  try {
    const me = person(root, 'me');
    writePolicy(me.dir);
    const env = { ...process.env }; for (const key of ['WISDOM_SESSION', 'CLAUDECODE', 'CODEX_THREAD_ID', 'CI', 'WISDOM_DATA_DIR']) delete env[key];
    const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args, '--cwd', me.dir], { encoding: 'utf8', env, windowsHide: true });
    // A command that starts no daemon: it only says how it is used.
    const usage = run('guide');
    assert.match(usage.stderr, /Use: wisdom guide/, 'the command itself ran');
    assert.match(usage.stderr, /set up again/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'ok'));
    assert.match(run('team', 'hooks', 'off').stderr, /wisdom team hooks is gone/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'ok'), 'still on');

    assert.match(run('disconnect').stdout, /Wisdom's git hooks are removed \(prepare-commit-msg, post-commit, post-rewrite, pre-push\)/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'missing'));
    assert.doesNotMatch(run('guide').stderr, /set up again/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'missing'), 'kept out after disconnect');

    const none = ['--claude-bin', 'wisdom-test-none', '--codex-bin', 'wisdom-test-none', '--pi-entry', 'wisdom-test-none', '--port', '0'];
    const connected = run('connect', ...none);
    assert.equal(connected.status, 0, connected.stderr);
    assert.match(connected.stdout, /This repo is in team mode/);
    assert.ok(hookStates(me.dir, me.data).every(hook => hook.state === 'ok'));
  } finally { spawnSync(process.execPath, [bin, 'daemon', 'stop', '--cwd', path.join(root, 'me')], { windowsHide: true }); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
});

test('a team file that came with a pull: doctor says so, and once the hooks are in, the next push sends the commits made before', { skip: !hasGit }, async () => {
  const root = temp();
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const alice = person(root, 'alice');
  alice.git('remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\ntwo\n');
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', 'origin', 'main');
  const bob = person(root, 'bob', origin);
  const daemon = await startDaemon(bob.data, 0);
  try {
    writePolicy(alice.dir);
    alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'team mode'); alice.git('push', '-q', 'origin', 'main');
    bob.git('pull', '-q');
    const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'bob-session-1', workspaceRoot: bob.dir, source: null });
    const send = (type: string, extra: Record<string, unknown>) => observeSession(daemon.connection, id, { observationId: randomUUID(), type, ...extra });
    await send('input', { data: { text: 'Make two say TWO.' } });
    await send('tool_started', { toolCallId: 'e1', toolName: 'edit', data: { input: { path: 'a.ts' } } });
    fs.writeFileSync(path.join(bob.dir, 'a.ts'), 'one\nTWO\n');
    await send('tool_finished', { toolCallId: 'e1', toolName: 'edit', isError: false, data: { content: 'ok' } });
    bob.git('commit', '-q', '-am', 'shout');
    const sha = bob.git('rev-parse', 'HEAD');
    for (let waited = 0; !refExists(bob.dir, recordRef(sha)) && waited < 20_000; waited += 200) await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(refExists(bob.dir, recordRef(sha)), 'the daemon kept its record');
    bob.git('push', '-q', 'origin', 'main');
    const remote = () => bob.git('ls-remote', origin, 'refs/wisdom/*');
    assert.equal(remote(), '', 'the bug: nothing reached the team');
    assert.match((await doctor(bob.data))!.detail, /pre-push missing/);

    assert.match(repairHooks(bob.dir, bob.data)!, /set up again/);
    assert.equal((await doctor(bob.data))?.level, 'ok');
    fs.writeFileSync(path.join(bob.dir, 'b.ts'), 'three\n');
    bob.git('add', '-A'); bob.git('commit', '-q', '-m', 'by hand'); bob.git('push', '-q', 'origin', 'main');
    const base = `refs/wisdom/${readPolicy(bob.dir)!.repoId}`;
    assert.match(remote(), new RegExp(`${base}/records/${sha}`));
    assert.match(remote(), new RegExp(`${base}/sessions/`));
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
