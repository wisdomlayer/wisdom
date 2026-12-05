import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { CommitWatcher } from '../src/team/watch.js';
import { installHooks } from '../src/team/hookfiles.js';
import { setModel } from '../src/team/guides.js';
import { readFile, recordRef } from '../src/team/gitrefs.js';
import { ReadStore } from '../src/storage/readstore.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;

/** A git project with one commit, and `.wisdom/` as the data folder. */
function project() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-watch-')));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\nwisdom.yaml\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  const data = path.join(dir, '.wisdom');
  fs.mkdirSync(data);
  return { dir, data, git };
}

function kept(dir: string, sha: string): boolean {
  return readFile(dir, recordRef(sha), 'record.json') !== undefined;
}

test('a leftover post-commit hook keeps no local record, so the watcher does', { skip: !hasGit }, () => {
  const { dir, data, git } = project();
  const store = new ReadStore(data);
  try {
    // Team hooks stay after wisdom-team.yaml is removed. The hook returns without a record
    // when the repository is in local mode and model guides are off.
    installHooks(dir, data);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'next');
    const sha = git('rev-parse', 'HEAD');
    assert.equal(kept(dir, sha), false, 'the leftover hook kept a record');
    const watcher = new CommitWatcher(store, data);
    assert.deepEqual(watcher.poll(), [sha]);
    assert.equal(kept(dir, sha), true);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a team file that cannot be read does not stop the watcher keeping a record', { skip: !hasGit }, () => {
  const { dir, data, git } = project();
  fs.writeFileSync(path.join(dir, 'wisdom-team.yaml'), 'version: [\n');
  installHooks(dir, data);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'next');
  const store = new ReadStore(data);
  try {
    const sha = git('rev-parse', 'HEAD');
    assert.equal(kept(dir, sha), false);
    assert.deepEqual(new CommitWatcher(store, data).poll(), [sha]);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the watcher stands aside while the post-commit hook will keep the record', { skip: !hasGit }, () => {
  const team = project();
  const local = project();
  // A second commit has a parent, so the watcher can keep it. Hooks go in after that commit,
  // so this test does not start the hook's background job.
  for (const repo of [team, local]) {
    fs.writeFileSync(path.join(repo.dir, 'a.txt'), 'two\n');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'next');
  }
  fs.writeFileSync(path.join(team.dir, 'wisdom-team.yaml'), 'version: 1\nrepoId: watchtest\n');
  installHooks(team.dir, team.data);
  setModel(local.data, true);
  installHooks(local.dir, local.data);
  const teamStore = new ReadStore(team.data);
  const localStore = new ReadStore(local.data);
  try {
    const teamHead = team.git('rev-parse', 'HEAD');
    const localHead = local.git('rev-parse', 'HEAD');
    assert.deepEqual(new CommitWatcher(teamStore, team.data).poll(), [], 'team mode');
    assert.equal(kept(team.dir, teamHead), false, 'team mode: the hook keeps the record');
    assert.deepEqual(new CommitWatcher(localStore, local.data).poll(), [], 'local model guides');
    assert.equal(kept(local.dir, localHead), false, 'local model guides: the hook keeps the record');
  } finally {
    teamStore.close();
    localStore.close();
    fs.rmSync(team.dir, { recursive: true, force: true });
    fs.rmSync(local.dir, { recursive: true, force: true });
  }
});
