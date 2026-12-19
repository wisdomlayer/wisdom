import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { marker } from '../src/core/paths.js';
import { listedProjects, projectsFile, rememberProject } from '../src/core/projects.js';
import { connect } from '../src/setup/connect.js';
import { hookState } from '../src/harnesses/launch.js';
import { uninstall } from '../src/setup/uninstall.js';
import { unattended, type Asker } from '../src/setup/setup.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));

/** A home of the test's own for the list and for Claude Code, and a way to make projects in it. */
function machine() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-uninstall-'));
  const saved = { home: process.env.WISDOM_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.WISDOM_HOME = path.join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  const project = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, '.wisdom'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wisdom', marker), JSON.stringify({ project: dir }));
    fs.writeFileSync(path.join(dir, 'wisdom.yaml'), 'version: 1\n');
    return { dir, data: path.join(dir, '.wisdom') };
  };
  const done = () => {
    process.env.WISDOM_HOME = saved.home; process.env.CLAUDE_CONFIG_DIR = saved.claude;
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { root, project, done };
}

const answering = (yes: boolean): Asker => ({ yes: async () => yes, choose: async () => undefined });

test('the list holds each project once, drops ones whose data folder is gone, and is written only on a change', () => {
  const m = machine();
  try {
    const a = m.project('a'), b = m.project('b');
    rememberProject(a.dir); rememberProject(b.dir); rememberProject(a.dir);
    assert.deepEqual(listedProjects(), [a.dir, b.dir]);
    const written = fs.statSync(projectsFile()).mtimeMs;
    rememberProject(b.dir);
    assert.equal(fs.statSync(projectsFile()).mtimeMs, written, 'nothing changed, nothing written');
    fs.rmSync(b.data, { recursive: true });
    rememberProject(a.dir);
    assert.deepEqual(listedProjects(), [a.dir], 'b lost its data folder');
    fs.writeFileSync(projectsFile(), 'not json');
    assert.deepEqual(listedProjects(), [], 'a broken file is an empty list, never an error');
  } finally { m.done(); }
});

test('uninstall stops and disconnects every listed project, keeps recordings unless told yes, and skips ones that are gone', async () => {
  const m = machine();
  try {
    const a = m.project('a'), b = m.project('b'), gone = m.project('gone');
    connect(a.data, ['claude-code']);
    assert.equal(hookState(a.data, 'claude-code', 'project'), 'current');
    for (const p of [a, b, gone]) rememberProject(p.dir);
    fs.rmSync(gone.dir, { recursive: true });

    // Kept: the recommended answer, and the only one with no one to ask.
    let said: string[] = [];
    assert.equal(await uninstall({ say: line => said.push(line), ask: unattended }), 0);
    const text = said.join('\n');
    assert.match(text, /gone: no Wisdom data folder there any more \(moved or deleted\), skipped\./);
    assert.match(text, /a: service not running\.\n  Wisdom is disconnected from .*a: .*\(Claude Code\)/);
    assert.match(text, /Recordings kept \(no one to ask: run wisdom uninstall at a terminal to delete them\)/);
    assert.match(text, /Last step: npm uninstall -g @wisdomlayer\/wisdom$/);
    assert.equal(hookState(a.data, 'claude-code', 'project'), 'none', 'the hook is out');
    assert.ok(!fs.existsSync(path.join(a.dir, '.claude', 'skills', 'wisdom-ledger')), 'the skill is out');
    assert.ok(fs.existsSync(a.data) && fs.existsSync(b.data), 'recordings kept');
    assert.deepEqual(listedProjects(), [a.dir, b.dir], 'still listed, so a later uninstall can delete them');

    said = [];
    assert.equal(await uninstall({ say: line => said.push(line), ask: answering(false) }), 0);
    assert.match(said.join('\n'), /Recordings kept: the projects stay on the list/);

    // Yes: data folders and wisdom.yaml go, and the list with them.
    said = [];
    assert.equal(await uninstall({ say: line => said.push(line), ask: answering(true) }), 0);
    assert.match(said.join('\n'), /a: recordings deleted\.\n.*b: recordings deleted\./);
    for (const p of [a, b]) {
      assert.ok(!fs.existsSync(p.data) && !fs.existsSync(path.join(p.dir, 'wisdom.yaml')));
      assert.ok(fs.existsSync(p.dir), 'the project itself stays');
    }
    assert.ok(!fs.existsSync(projectsFile()), 'an empty list leaves no file');

    said = [];
    assert.equal(await uninstall({ say: line => said.push(line), ask: answering(true) }), 0);
    assert.deepEqual(said, ['No project on this machine has Wisdom set up.', 'Last step: npm uninstall -g @wisdomlayer/wisdom']);
  } finally { m.done(); }
});

test('CLI: commands add their project to the list (doctor does not); uninstall finds the one it runs in; disconnect --delete needs a person', () => {
  const m = machine();
  try {
    const a = m.project('a'), b = m.project('b');
    const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } });
    run(a.dir, 'doctor');
    assert.deepEqual(listedProjects(), [], 'doctor changes nothing');
    run(a.dir, 'guide');
    assert.deepEqual(listedProjects(), [a.dir], 'a project set up before the list joins it at its next command');

    // b is on no list: uninstall run inside it still undoes it.
    connect(b.data, ['claude-code']);
    const undone = run(b.dir, 'uninstall');
    assert.equal(undone.status, 0, undone.stderr);
    assert.match(undone.stdout, /b: service not running\./);
    assert.equal(hookState(b.data, 'claude-code', 'project'), 'none');
    assert.ok(fs.existsSync(b.data), 'kept: no one was there to say yes');

    // Refused before anything changes: the project stays connected, its recordings kept (policy 3.7).
    connect(a.data, ['claude-code']);
    const refused = run(a.dir, 'disconnect', '--delete');
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /^Nothing changed: deleting the recordings needs a yes from a person at a terminal\. Run wisdom disconnect --delete there/);
    assert.doesNotMatch(refused.stdout, /disconnected from/);
    assert.equal(hookState(a.data, 'claude-code', 'project'), 'current', 'still connected');
    assert.ok(fs.existsSync(a.data));
    // --yes in manual mode, the default: refused the same way.
    const manual = run(a.dir, 'disconnect', '--delete', '--yes');
    assert.equal(manual.status, 1);
    assert.match(manual.stdout, /^Nothing changed: --yes counts only with agents: trusted in wisdom\.yaml/);
    assert.equal(hookState(a.data, 'claude-code', 'project'), 'current', 'still connected');
    // With agents: trusted, --yes confirms: disconnected and deleted.
    fs.writeFileSync(path.join(a.dir, 'wisdom.yaml'), 'version: 1\nagents: trusted\n');
    const trusted = run(a.dir, 'disconnect', '--delete', '--yes');
    assert.equal(trusted.status, 0, trusted.stdout + trusted.stderr);
    assert.match(trusted.stdout, /Wisdom is disconnected from /);
    assert.match(trusted.stdout, /Confirmed with --yes, as agents: trusted in wisdom\.yaml allows\./);
    assert.match(trusted.stdout, /Recordings deleted:/);
    assert.equal(fs.existsSync(a.data), false);
    assert.equal(fs.existsSync(path.join(a.dir, 'wisdom.yaml')), false);
    assert.match(run(a.dir, '--help').stdout, /wisdom uninstall {16}Undo Wisdom in every project/);
  } finally { m.done(); }
});
