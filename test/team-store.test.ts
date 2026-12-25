/** The team's store behind one port (policy 11.4): the git adapter keeps the refs Wisdom has
 * always used on the remote, and a store this version does not have is refused by name. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { commitData } from '../src/commit-data/index.js';
import { gitText, readPolicy, type Policy } from '../src/team/gitrefs.js';
import { SendFailed, teamRemote } from '../src/team/team-store/index.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const policy: Policy = { version: 1, repoId: 'store-test-1' };

function clones(): { root: string; a: string; b: string; origin: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-team-store-')));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin], { windowsHide: true });
  const clone = (name: string) => {
    const dir = path.join(root, name);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
    fs.mkdirSync(dir); git('init', '-q', '-b', 'main'); git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`);
    git('remote', 'add', 'origin', origin);
    return dir;
  };
  return { root, a: clone('a'), b: clone('b'), origin };
}

test('team store: a store this version does not have is refused by name; git is the default', async () => {
  await assert.rejects(teamRemote('.', { ...policy, store: 's3' }), /names store: s3, which needs the add-on package @wisdomlayer\/enterprise/);
  assert.equal((await teamRemote('.', policy)).name, 'origin');
  assert.equal((await teamRemote('.', { ...policy, remote: 'team' }, 'other')).name, 'other');
});

test('team store: the team file\'s store is checked', { skip: !hasGit }, () => {
  const { root, a } = clones();
  try {
    fs.writeFileSync(path.join(a, 'wisdom-team.yaml'), 'version: 1\nrepoId: store-test-1\nstore: Not A Name\n');
    assert.throws(() => readPolicy(a), /store must be a store's name, such as git/);
    fs.writeFileSync(path.join(a, 'wisdom-team.yaml'), 'version: 1\nrepoId: store-test-1\nstore: git\n');
    assert.equal(readPolicy(a)!.store, 'git');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('team store (git): send, index and bring move items between clones on the refs Wisdom has always used', { skip: !hasGit }, async () => {
  const { root, a, b, origin } = clones();
  try {
    const c = 'c'.repeat(40);
    const one = commitData(a);
    const record = one.records.put(c, '{"r":1}\n', 'record');
    const session = one.sessions.write({ 'session.wisdom-share': Buffer.from('x'), 'meta.json': '{}\n' }, 'session');
    const deleted = one.deletions.write('[]\n', 'deleted');
    const remoteA = await teamRemote(a, policy);
    await remoteA.send([{ kind: 'record', id: c, version: record }, { kind: 'session', id: 'rec/s1', version: session }, { kind: 'deleted', id: '', version: deleted }]);
    assert.equal(gitText(origin, ['rev-parse', `refs/wisdom/store-test-1/records/${c}`]), record);
    assert.equal(gitText(origin, ['rev-parse', 'refs/wisdom/store-test-1/sessions/rec/s1']), session);

    const remoteB = await teamRemote(b, policy);
    const index = await remoteB.index();
    assert.equal(index.size, 3);
    assert.deepEqual(index.ids('session'), ['rec/s1']);
    assert.deepEqual(index.ids('deleted'), ['']);
    assert.equal(index.get({ kind: 'record', id: c }), record);
    assert.equal(index.has({ kind: 'link', id: c }), false);
    // Only what is asked and the team has; again, nothing new comes.
    assert.equal(await remoteB.bring(index, [{ kind: 'record', id: c }, { kind: 'link', id: c }, { kind: 'deleted', id: '' }]), 2);
    assert.equal(await remoteB.bring(index, [{ kind: 'record', id: c }]), 0);
    const two = commitData(b);
    assert.equal(two.records.version('team', c), record);
    assert.equal(two.records.version('own', c), undefined, 'the team\'s copy goes beside this clone\'s own');
    assert.equal(two.deletions.version(), deleted);
    await remoteB.bringAll(index, ['session']);
    assert.equal(two.sessions.version('team', 'rec/s1'), session);

    // Removed in the same send; one that does not build on the team's is refused.
    await remoteA.send([], [{ kind: 'session', id: 'rec/s1' }]);
    assert.equal((await remoteB.index()).has({ kind: 'session', id: 'rec/s1' }), false);
    const unrelated = two.records.write('{"r":2}\n', 'unrelated');
    await assert.rejects(remoteB.send([{ kind: 'record', id: c, version: unrelated }]), (error: unknown) => error instanceof SendFailed && /rejected|failed to push/.test(error.reason));
    // An unreachable remote says how to name another.
    await assert.rejects((await teamRemote(b, policy, 'nowhere')).index(), /Cannot reach the remote "nowhere".*Name another with --remote/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
