import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { commitData } from '../src/commit-data/index.js';
import { itemRef } from '../src/commit-data/git-refs.js';
import { gitText } from '../src/team/gitrefs.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

function repo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-commit-data-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'maya'); git('config', 'user.email', 'maya@example.com');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git('add', '-A'); git('commit', '-q', '-m', 'start');
  return dir;
}

test('commit data in git refs: each kind and scope where Wisdom has always kept it, own before the team\'s copy', { skip: !hasGit }, () => {
  const dir = repo();
  try {
    const data = commitData(dir);
    const c = 'c'.repeat(40);
    // Nothing kept yet.
    assert.equal(data.records.text(c), undefined);
    assert.equal(data.records.known().size, 0);

    // The team's copy alone is read; this clone's own, once there, comes first.
    const theirs = data.records.write('{"from":"team"}\n', 'theirs');
    data.records.set('team', c, theirs);
    assert.equal(data.records.text(c), '{"from":"team"}\n');
    const own = data.records.put(c, '{"from":"own"}\n', 'own');
    assert.equal(data.records.text(c), '{"from":"own"}\n');
    assert.deepEqual([...data.records.known()], [[c, own]]);
    // The refs are the ones Wisdom has always used, so older clones and git pull see the same.
    assert.equal(gitText(dir, ['rev-parse', 'refs/wisdom/records/' + c]), own);
    assert.equal(gitText(dir, ['rev-parse', 'refs/wisdom/fetched/records/' + c]), theirs);
    assert.equal(itemRef('records', 'final', c), 'refs/wisdom/final/' + c);
    assert.equal(itemRef('sessions', 'team', 'r/s'), 'refs/wisdom/fetched/sessions/r/s');
    assert.equal(itemRef('deletions', 'own', ''), 'refs/wisdom/deleted');

    // A new version builds on the one before; history and descends follow it.
    const next = data.records.put(c, '{"from":"own","v":2}\n', 'own 2', own);
    assert.equal(data.records.descends(own, next), true);
    assert.equal(data.records.descends(next, own), false);
    assert.deepEqual(data.records.history(next), [next, own]);
    assert.deepEqual(data.records.history(next, own), [next]);

    // Several pointers move all or none, and only from where the caller saw them.
    assert.throws(() => data.records.apply([
      { scope: 'final', commit: c, version: next },
      { scope: 'own', commit: c, version: theirs, old: own },     // moved meanwhile: it is at `next`
    ]));
    assert.equal(data.records.version('final', c), undefined, 'nothing moved');
    data.records.apply([{ scope: 'final', commit: c, version: next }, { scope: 'own', commit: c, version: theirs, old: next }]);
    assert.equal(data.records.version('own', c), theirs);
    assert.equal(data.records.version('final', c), next);

    // Records found by their Wisdom-Record ID, in the order asked.
    const d = 'd'.repeat(40), e = 'e'.repeat(40);
    data.records.put(d, '{"recordId": "r-dddddddd"}\n', 'd');
    data.records.put(e, '{"recordId": "r-eeeeeeee"}\n', 'e');
    assert.deepEqual(data.records.withIds(['r-eeeeeeee', 'r-dddddddd']).map(found => found.commit), [e, d]);

    // Links: a new version goes on top of the one there.
    const first = data.links.put(c, '{"n":1}\n', 'link');
    const second = data.links.put(c, '{"n":2}\n', 'link');
    assert.equal(data.records.descends(first, second), true);
    assert.equal(data.links.read('own', c)?.toString('utf8'), '{"n":2}\n');
    assert.deepEqual([...data.links.readAll('own')].map(([commit, bytes]) => [commit, bytes?.toString('utf8')]), [[c, '{"n":2}\n']]);

    // Sessions by key (recorder/id), and the one deletion list.
    const session = data.sessions.write({ 'session.wisdom-share': Buffer.from('share'), 'meta.json': '{}\n' }, 'session');
    data.sessions.set('team', 'rec/s1', session);
    assert.deepEqual([...data.sessions.list('team').keys()], ['rec/s1']);
    assert.equal(data.sessions.file(session, 'session.wisdom-share')?.toString('utf8'), 'share');
    data.sessions.drop('team', 'rec/s1');
    data.sessions.drop('team', 'rec/s1');   // already gone: nothing happens
    assert.equal(data.sessions.list('team').size, 0);
    assert.equal(data.deletions.read(), undefined);
    data.deletions.set(data.deletions.write('[]\n', 'deleted', data.deletions.version()));
    assert.equal(data.deletions.read()?.toString('utf8'), '[]\n');

    // Everything kept, under the store's own names: what a build watches for changes.
    const fingerprint = data.fingerprint();
    assert.equal(fingerprint.get('refs/wisdom/records/' + c), theirs);
    assert.equal(fingerprint.get('refs/wisdom/deleted'), data.deletions.version());
    // No branch was touched.
    assert.equal(gitText(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/']), 'refs/heads/main');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
