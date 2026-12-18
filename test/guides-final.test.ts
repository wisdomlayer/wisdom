import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { commitFiles, FETCHED_RECORDS, policyCommands, readFile, readPolicy, recordRef, resolve, trustCommands, writePolicy } from '../src/team/gitrefs.js';
import { guideCommit, installHooks } from '../src/team/githooks.js';
import { modelOn, setModel } from '../src/team/guides.js';
import { setSync } from '../src/team/relink.js';
import { plainWritten } from '../src/team/writer.js';
import { prCheck } from '../src/team/team.js';
import { observeSession, openSession } from './session.js';

/** A guide that passed its check is final once pushed (issues 18 and 9, policy 6.12). */

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const obs = (type: string, extra: Record<string, unknown> = {}) => ({ observationId: randomUUID(), type, ...extra });
const SECRET = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

function person(root: string, name: string, origin: string, clone: boolean) {
  const dir = path.join(root, name);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (clone) execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', origin, dir], { windowsHide: true });
  else { fs.mkdirSync(dir); git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', origin); }
  git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\n');
  const real = fs.realpathSync(dir);
  return { dir: real, data: path.join(real, '.wisdom'), git };
}

/** A team repository with one agent commit. The stand-in writer does what `mode` says: a numbered
 * guide ("ok"), one with a false citation ("bad"), one with a secret, a slow one, or none ("fail"). */
async function team(run: (t: Awaited<ReturnType<typeof setup>>) => Promise<void>, mode = 'ok', model = true) {
  const t = await setup(mode, model);
  try { await run(t); } finally { await t.close(); fs.rmSync(t.root, { recursive: true, force: true, maxRetries: 5 }); }
}

async function setup(first: string, model: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-final-')));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const modeFile = path.join(root, 'mode'), countFile = path.join(root, 'count');
  fs.writeFileSync(modeFile, first); fs.writeFileSync(countFile, '0');
  const writer = path.join(root, 'writer.mjs');
  fs.writeFileSync(writer, `import fs from 'node:fs';
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', async () => {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
  fs.writeFileSync(${JSON.stringify(path.join(root, 'prompt'))}, input);
  if (mode === 'fail') process.exit(3);
  if (mode === 'slow') await new Promise(done => setTimeout(done, 5000));
  const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(n));
  const items = input.slice(input.indexOf('## Sessions'), input.indexOf('\\nCommit ')).split('\\n').filter(line => line.startsWith('- '));
  const out = ['## Summary', 'Guide number ' + n + '.' + (mode === 'secret' ? ' ${SECRET}' : ''), '', '## Sessions'];
  for (const line of items) {
    const at = /^- session (\\S+) .* last point (t\\d+)/.exec(line);
    out.push(line, '  Made here [' + (mode === 'bad' ? 't99/c9' : at[2]) + ' ' + at[1] + '].');
  }
  process.stdout.write(out.join('\\n') + '\\n');
});
`);
  const alice = person(root, 'alice', origin, false);
  fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\ntwo\n');
  const { file } = writePolicy(alice.dir);
  fs.writeFileSync(file, stringify({ ...parse(fs.readFileSync(file, 'utf8')), guides: { command: `"${process.execPath}" "${writer}"` } }));
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', 'origin', 'main');
  const repoId = readPolicy(alice.dir)!.repoId;
  const daemon = await startDaemon(alice.data, 0);
  installHooks(alice.dir, alice.data);
  if (model) setModel(alice.data, true);
  trustCommands(alice.data, policyCommands(readPolicy(alice.dir)));
  const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'alice-session-1', workspaceRoot: alice.dir, source: null });
  const send = (o: unknown) => observeSession(daemon.connection, id, o);
  const local = (sha: string, dir = alice.dir) => { const bytes = readFile(dir, recordRef(sha), 'record.json'); return bytes ? JSON.parse(bytes.toString('utf8')) : undefined; };
  const remoteName = (sha: string) => `refs/wisdom/${repoId}/records/${sha}`;
  const remote = (sha: string) => { const bytes = readFile(origin, remoteName(sha), 'record.json'); return bytes ? JSON.parse(bytes.toString('utf8')) : undefined; };
  let n = 0;
  const commit = async () => {
    n++;
    await send(obs('input', { data: { text: `Change ${n}.` } }));
    await send(obs('tool_started', { toolCallId: `e${n}`, toolName: 'edit', data: { input: { path: 'a.ts' } } }));
    fs.writeFileSync(path.join(alice.dir, 'a.ts'), `one\nTWO ${n}\n`);
    await send(obs('tool_finished', { toolCallId: `e${n}`, toolName: 'edit', isError: false, data: { content: 'ok' } }));
    alice.git('commit', '-q', '-am', `change ${n}`);
    const sha = alice.git('rev-parse', 'HEAD');
    for (let waited = 0; waited < 60_000; waited += 100) {
      const record = local(sha);
      if ((record?.guide || record?.guideMissing) && !fs.existsSync(path.join(alice.data, 'jobs', sha))) return sha;
      await new Promise(done => setTimeout(done, 100));
    }
    throw new Error('Timed out waiting for the commit\'s job');
  };
  const push = () => { const result = spawnSync('git', ['push', 'origin', 'main'], { cwd: alice.dir, encoding: 'utf8', windowsHide: true }); assert.equal(result.status, 0, result.stderr); return result.stderr; };
  const summary = (record: any) => /Guide number (\d+)/.exec(record?.guide?.text ?? '')?.[1];
  return { root, origin, alice, daemon, commit, push, local, remote, remoteName, summary, setMode: (m: string) => fs.writeFileSync(modeFile, m),
    fetch: () => call(daemon.connection, '/team', { action: 'fetch' }), close: () => daemon.close() };
}

test('a guide is replaced freely before its push, goes with it, and is final after it', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  await guideCommit(t.alice.data, sha);
  assert.equal(t.summary(t.local(sha)), '2');
  assert.equal(t.local(sha).guide.by, 'alice');
  t.push();
  assert.equal(t.summary(t.remote(sha)), '2');
  const before = resolve(t.alice.dir, recordRef(sha));
  await assert.rejects(guideCommit(t.alice.data, sha), /already has a guide, by .* for alice, .* It passed its check and was pushed, so it is final\.$/);
  assert.equal(resolve(t.alice.dir, recordRef(sha)), before);
  assert.match(t.push(), /0 commit records/);
}));

test('a missing guide added after the push reaches the remote and a teammate, and a fetch in between does not lose it (issue 9)', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  assert.equal(t.remote(sha).guide, undefined);
  const before = await prCheck(t.alice.dir, `${sha}~1..${sha}`);
  assert.equal(before.ok, false);
  assert.match(before.text, /agent work without a guide[^]*^to fix a guide: someone with its sessions recorded runs wisdom guide <commit>/m);
  t.setMode('ok');
  await guideCommit(t.alice.data, sha);
  await t.fetch();
  assert.equal(t.summary(t.local(sha)), '1', 'a fetch keeps the guide the remote lacks');
  t.push();
  assert.equal(t.summary(t.remote(sha)), '1');
  const bob = person(t.root, 'bob', t.origin, true);
  const check = await prCheck(bob.dir, `${sha}~1..${sha}`);
  assert.equal(check.ok, true, check.text);
  assert.match(check.text, /^warning: 1 guide written by a model, so it may be wrong/m);
  assert.equal(t.summary(t.local(sha, bob.dir)), '1');
}, 'fail'));

test('a guide that failed its check fails CI and can be replaced after its push', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  assert(t.local(sha).guide.problems.length);
  t.push();
  assert.equal((await prCheck(t.alice.dir, `${sha}~1..${sha}`)).ok, false);
  t.setMode('ok');
  await guideCommit(t.alice.data, sha);
  t.push();
  assert.deepEqual(t.remote(sha).guide.problems, []);
  assert.equal((await prCheck(t.alice.dir, `${sha}~1..${sha}`)).ok, true);
}, 'bad'));

test('a failing new guide never takes the place of one that passed', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.setMode('bad');
  await assert.rejects(guideCommit(t.alice.data, sha), /did not pass its check .* so the one already there stays/);
  assert.equal(t.summary(t.local(sha)), '1');
}));

test('by default no model runs: a plain guide, which passes CI with a warning and is final once pushed', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  assert.equal(t.local(sha).guide.writer, 'Wisdom, no model');
  assert.equal(fs.readFileSync(path.join(t.root, 'count'), 'utf8'), '0', 'the writer never ran');
  // Guides stored before 0.6.2 carry the older label.
  assert(plainWritten({ writer: 'Wisdom, no model (wisdom guide off)' }) && !plainWritten({ writer: 'claude-haiku-5-5 via Claude Code' }));
  t.push();
  const check = await prCheck(t.alice.dir, `${sha}~1..${sha}`);
  assert.equal(check.ok, true, check.text);
  assert.match(check.text, /^warning: 1 guide built from the record with no model/m);
  await assert.rejects(guideCommit(t.alice.data, sha), /so it is final/);
  // Asked for before the push, a model's guide takes the plain one's place.
  const next = await t.commit();
  await guideCommit(t.alice.data, next, { model: true });
  // and a plain one never takes a passing model's place.
  await assert.rejects(guideCommit(t.alice.data, next), /a plain one does not replace it/);
  t.push();
  assert.equal(t.summary(t.remote(next)), '1');
}, 'ok', false));

test('a passing guide on the remote wins over one written here, and the push says so', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  const base = resolve(t.origin, t.remoteName(sha))!;
  // Another machine's guide reaches the remote first.
  const bob = person(t.root, 'bob', t.origin, true);
  bob.git('fetch', '-q', 'origin', `${t.remoteName(sha)}:refs/tmp/r`);
  const theirs = { ...t.remote(sha), guide: { text: '## Summary\nGuide number 77.\n', writtenAt: new Date().toISOString(), writer: 'another machine', problems: [], derived: true } };
  delete theirs.guideMissing;
  bob.git('push', '-q', 'origin', `${commitFiles(bob.dir, { 'record.json': JSON.stringify(theirs) }, 'bob', base)}:${t.remoteName(sha)}`);
  t.setMode('ok');
  // Written while the remote could not be asked.
  t.alice.git('remote', 'set-url', 'origin', path.join(t.root, 'nowhere.git'));
  await guideCommit(t.alice.data, sha);
  t.alice.git('remote', 'set-url', 'origin', t.origin);
  assert.equal(t.summary(t.local(sha)), '1');
  assert.match(t.push(), new RegExp(`${sha.slice(0, 12)} already had a final guide on origin, so that one stays and yours was dropped`));
  assert.equal(t.summary(t.remote(sha)), '77');
  assert.equal(t.summary(t.local(sha)), '77');
}, 'fail'));

test('two versions without a final guide: the passing one written here goes on top of the remote\'s', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  const base = resolve(t.origin, t.remoteName(sha))!;
  const bob = person(t.root, 'bob', t.origin, true);
  bob.git('fetch', '-q', 'origin', `${t.remoteName(sha)}:refs/tmp/r`);
  const other = commitFiles(bob.dir, { 'record.json': JSON.stringify({ ...t.remote(sha), guideMissing: 'another cause' }) }, 'bob', base);
  bob.git('push', '-q', 'origin', `${other}:${t.remoteName(sha)}`);
  t.setMode('ok');
  t.alice.git('remote', 'set-url', 'origin', path.join(t.root, 'nowhere.git'));
  await guideCommit(t.alice.data, sha);
  t.alice.git('remote', 'set-url', 'origin', t.origin);
  t.push();
  assert.equal(t.summary(t.remote(sha)), '1');
  assert.equal(t.remote(sha).guideMissing, undefined);
  assert.equal(execFileSync('git', ['rev-parse', `${t.remoteName(sha)}^`], { cwd: t.origin, encoding: 'utf8' }).trim(), other, 'fast-forward, the other version beneath');
}, 'fail'));

test('a final record changed on the remote with plain git: a clone that saw it keeps it, says so at each push, and pushes nothing over it', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  const bob = person(t.root, 'bob', t.origin, true);
  await prCheck(bob.dir, `${sha}~1..${sha}`);
  const changed = { ...t.remote(sha), guide: { ...t.remote(sha).guide, text: '## Summary\nGuide number 99.\n' } };
  bob.git('push', '-q', '-f', 'origin', `${commitFiles(bob.dir, { 'record.json': JSON.stringify(changed) }, 'changed')}:${t.remoteName(sha)}`);
  const next = await t.commit();
  for (const said of [t.push(), t.push()]) assert.match(said, new RegExp(`the record of ${sha.slice(0, 12)} on origin was changed after its guide was final`));
  assert.equal(t.summary(t.local(sha)), '1');
  assert.equal(t.summary(t.remote(sha)), '99', 'nothing is pushed over it');
  assert.equal(t.summary(t.remote(next)), '2', 'other records still go');
  await prCheck(bob.dir, `${sha}~1..${sha}`);
  assert.equal(t.summary(t.local(sha, bob.dir)), '1');
  assert.ok(resolve(bob.dir, `${FETCHED_RECORDS}${sha}`));
}));

test('a git pull with team sync on cannot replace a final guide this clone saw, and the change is still reported', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  const bob = person(t.root, 'bob', t.origin, true);
  await prCheck(bob.dir, `${sha}~1..${sha}`);
  setSync(t.alice.dir, true);
  setSync(bob.dir, true);
  const eve = person(t.root, 'eve', t.origin, true);
  const changed = { ...t.remote(sha), guide: { ...t.remote(sha).guide, text: '## Summary\nGuide number 99.\n' } };
  eve.git('push', '-q', '-f', 'origin', `${commitFiles(eve.dir, { 'record.json': JSON.stringify(changed) }, 'changed')}:${t.remoteName(sha)}`);
  for (const clone of [t.alice, bob]) {
    clone.git('pull', '-q', 'origin', 'main');
    clone.git('fetch', '-q', 'origin');
    assert.equal(t.summary(JSON.parse(readFile(clone.dir, `${FETCHED_RECORDS}${sha}`, 'record.json')!.toString())), '99', 'the pull did bring the change beside');
  }
  await t.commit();
  for (const said of [t.push(), t.push()]) assert.match(said, new RegExp(`the record of ${sha.slice(0, 12)} on origin was changed after its guide was final`));
  assert.equal(t.summary(t.local(sha)), '1');
  await assert.rejects(guideCommit(t.alice.data, sha), /so it is final/);
  await prCheck(bob.dir, `${sha}~1..${sha}`);
  assert.equal(t.summary(t.local(sha, bob.dir)), '1');
}));

test('a push of records that is refused once is tried again, and only once', { skip: !hasGit }, () => team(async t => {
  const hook = path.join(t.origin, 'hooks', 'update');
  const refuse = (times: number) => {
    fs.rmSync(path.join(t.origin, 'refused'), { force: true });
    fs.writeFileSync(hook, `#!/bin/sh\ncase "$1" in refs/wisdom/*/records/*) echo x >> "$GIT_DIR/refused"; [ $(wc -l < "$GIT_DIR/refused") -le ${times} ] && exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  };
  refuse(1);
  const sha = await t.commit();
  t.push();
  assert.equal(t.summary(t.remote(sha)), '1');
  refuse(9);
  const second = await t.commit();
  assert.match(t.push(), /Records could not be pushed/);
  assert.equal(t.remote(second), undefined);
  assert.equal(fs.readFileSync(path.join(t.origin, 'refused'), 'utf8').trim().split('\n').length, 2);
}));

test('a secret in a guide added after the push is redacted in every version the remote gets', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.push();
  t.setMode('secret');
  await guideCommit(t.alice.data, sha);
  assert.match(t.local(sha).guide.text, new RegExp(SECRET));
  t.push();
  assert.equal(t.summary(t.remote(sha)), '1');
  const all = execFileSync('git', ['log', '-p', '--format=%H', t.remoteName(sha)], { cwd: t.origin, encoding: 'utf8' });
  assert.doesNotMatch(all, new RegExp(SECRET));
  await assert.rejects(guideCommit(t.alice.data, sha), /so it is final/);
}, 'fail'));

test('a push waits for a guide being written, and a second writer is refused meanwhile', { skip: !hasGit }, () => team(async t => {
  const sha = await t.commit();
  t.setMode('slow');
  const module = new URL('../src/team/githooks.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `const { guideCommit } = await import(${JSON.stringify(module)}); await guideCommit(${JSON.stringify(t.alice.data)}, ${JSON.stringify(sha)});`], { windowsHide: true, stdio: 'ignore' });
  const ended = new Promise(done => child.on('exit', done));
  for (let waited = 0; waited < 20_000 && !fs.existsSync(path.join(t.alice.data, 'jobs', sha)); waited += 50) await new Promise(done => setTimeout(done, 50));
  await assert.rejects(guideCommit(t.alice.data, sha), /A guide is already being written/);
  assert.match(t.push(), /waiting for 1 commit guide/);
  await ended;
  assert.equal(t.summary(t.remote(sha)), '2');
}));

test('wisdom guide --ignore, plain and by a model: the session is listed with its reason and Wisdom\'s count, kept out of the prompt, and still pushed', { skip: !hasGit }, () => team(async t => {
  // A second session makes part of the same commit.
  const { captureId } = await openSession(t.daemon.connection, { harness: 'pi', sessionId: 'noisy-session-2', workspaceRoot: t.alice.dir, source: null });
  const send = (o: unknown) => observeSession(t.daemon.connection, captureId, o);
  await send(obs('input', { data: { text: 'NOISY REQUEST' } }));
  await send(obs('tool_started', { toolCallId: 'n1', toolName: 'edit', data: { input: { path: 'b.ts' } } }));
  fs.writeFileSync(path.join(t.alice.dir, 'b.ts'), 'new\n');
  await send(obs('tool_finished', { toolCallId: 'n1', toolName: 'edit', isError: false, data: { content: 'ok' } }));
  t.alice.git('add', 'b.ts');
  const sha = await t.commit();
  assert.match(t.local(sha).guide.text, /^- session noisy-se · pi · last point t1$/m);
  fs.writeFileSync(path.join(t.alice.data, 'wisdom.json'), '{}');
  const bin = path.resolve('dist', 'src', 'bin.js');
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, 'guide', ...args], { cwd: t.alice.dir, encoding: 'utf8', windowsHide: true });
  const line = /^- noisy-se · worked on 1 of 2 pieces, 1 of them alone · "only tried things" \(reason given with the command\)$/m;

  const plain = run(sha, '--ignore', 'noisy-se: only tried things');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(t.local(sha).guide.writer, 'Wisdom, no model');
  assert.match(t.local(sha).guide.text, line);
  assert.doesNotMatch(t.local(sha).guide.text, /session noisy-se/);

  fs.writeFileSync(path.join(t.root, 'count'), '0');
  const model = run(sha, '--model', '--ignore', 'noisy-se: only tried things');
  assert.equal(model.status, 0, model.stderr);
  assert.match(t.local(sha).guide.writer, /model not named/);
  assert.deepEqual(t.local(sha).guide.problems, []);
  assert.match(t.local(sha).guide.text, line);
  assert.doesNotMatch(fs.readFileSync(path.join(t.root, 'prompt'), 'utf8'), /NOISY REQUEST|noisy-se/);

  // Refused, and nothing changes.
  const before = resolve(t.alice.dir, recordRef(sha));
  assert.match(run(sha, '--model', '--ignore', 'noisy-se').stderr, /needs a session and a reason/);
  assert.match(run(sha, '--model', '--ignore', 'noisy-se/t1: x').stderr, /whole sessions/);
  assert.match(run('on').stderr, /is now: wisdom guide model on/);
  assert.match(run('model').stderr, /Use: wisdom guide model on\|off/);
  assert.match(run('model', 'enable').stderr, /is now: wisdom guide model on/);
  assert.match(run('model', 'on', '--model').stderr, /go with wisdom guide <commit>/);
  assert.equal(resolve(t.alice.dir, recordRef(sha)), before);

  t.push();
  assert.match(t.remote(sha).guide.text, line);
  assert.match(execFileSync('git', ['ls-remote', t.origin, 'refs/wisdom/*'], { encoding: 'utf8' }), /\/noisy-session-2$/m);
  assert.equal((await prCheck(t.alice.dir, `${sha}~1..${sha}`)).ok, true);

  // The switch, and the name the setting had before 0.6.2.
  assert.equal(run('model', 'on').status, 0);
  assert.equal(modelOn(t.alice.data), true);
  assert.equal(run('model', 'off').status, 0);
  assert.equal(modelOn(t.alice.data), false);
  fs.writeFileSync(path.join(t.alice.dir, 'wisdom.yaml'), 'version: 1\nguides:\n  on: true\n');
  assert.equal(modelOn(t.alice.data), true);
}, 'ok', false));
