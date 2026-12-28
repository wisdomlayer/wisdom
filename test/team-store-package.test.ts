/** A store from the add-on package, in a git hook's own process (policy 11.11; plan,
 * step 7). The package is laid out as npm lays out a global install: Wisdom and the package side by
 * side in one node_modules, Wisdom finding it from its own folder, with no switch for tests. The
 * package here is a stand-in: a store that keeps the team's data in a folder (one file per object
 * and pointer), so the hook's process and the test both see it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { recorderId, writePolicy } from '../src/team/gitrefs.js';
import { installHooks } from '../src/team/hookfiles.js';
import { recordCommit } from '../src/team/githooks.js';
import { writeLink } from '../src/team/links.js';
import { findStore, teamRemote } from '../src/team/team-store/index.js';
import { diagnose } from '../src/setup/doctor.js';
import { observeSession, openSession } from './session.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const obs = (type: string, extra: Record<string, unknown> = {}) => ({ observationId: randomUUID(), type, ...extra });
const repo = fileURLToPath(new URL('../../', import.meta.url));
const unix = (file: string) => file.replaceAll('\\', '/');

/** The stand-in package: the planned server's shape (objects by name, pointers that move only
 * forward), kept in the folder WISDOM_TEST_STORE names. Plain JavaScript, using only what Wisdom
 * hands it (the kit), as a real package would. */
const PACKAGE = `import fs from 'node:fs';
import path from 'node:path';
// Loading leaves a mark, so a test can see whether Wisdom loaded the package at all.
if (process.env.WISDOM_TEST_STORE) { fs.mkdirSync(process.env.WISDOM_TEST_STORE, { recursive: true }); fs.writeFileSync(path.join(process.env.WISDOM_TEST_STORE, 'loaded'), ''); }
const HERE = { record: ['records', 'team'], link: ['links', 'team'], session: ['sessions', 'team'], deleted: ['deletions', 'own'] };
const key = item => item.kind + ':' + item.id;
function folder(project, policy, remoteName, kit) {
  const root = process.env.WISDOM_TEST_STORE;
  const file = name => path.join(root, name);
  const read = (name, empty) => { try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return empty; } };
  const write = (name, value) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), JSON.stringify(value)); };
  const object = name => { const o = read('objects/' + name + '.json'); return o && { ...o, bytes: Buffer.from(o.bytes, 'base64') }; };
  const descends = (older, newer) => {
    const todo = [newer], seen = new Set();
    for (let at = todo.pop(); at; at = todo.pop()) { if (at === older) return true; if (seen.has(at)) continue; seen.add(at); todo.push(...(object(at)?.parents ?? [])); }
    return false;
  };
  const local = () => kit.commitData(project).store;
  const bring = async (index, items) => {
    const store = local(); let count = 0;
    for (const item of items) {
      const version = index.get(item), [kind, scope] = HERE[item.kind];
      if (!version || store.version(kind, scope, item.id) === version) continue;
      store.receive(read('made/' + version + '.json', []).map(object));
      store.set(kind, scope, item.id, version); count++;
    }
    return count;
  };
  const keep = objects => { for (const o of objects) if (!fs.existsSync(file('objects/' + o.name + '.json'))) write('objects/' + o.name + '.json', { ...o, bytes: Buffer.from(o.bytes).toString('base64') }); };
  return {
    name: 'folder',
    async index() {
      const items = read('items.json', {});
      return { get: item => items[key(item)], has: item => key(item) in items, size: Object.keys(items).length,
        ids: kind => Object.keys(items).filter(k => k.startsWith(kind + ':')).map(k => k.slice(kind.length + 1)).sort() };
    },
    bring,
    async bringAll(index, kinds) { await bring(index, kinds.flatMap(kind => index.ids(kind).map(id => ({ kind, id })))); },
    async send(put, remove = []) {
      const items = read('items.json', {}), store = local();
      for (const item of put) {
        keep(store.objects([item.version]));
        const there = items[key(item)];
        if (there && there !== item.version && !descends(there, item.version)) throw new kit.SendFailed('rejected ' + key(item));
      }
      for (const item of put) { write('made/' + item.version + '.json', store.objects([item.version]).map(o => o.name)); items[key(item)] = item.version; }
      for (const item of remove) delete items[key(item)];
      write('items.json', items);
    },
  };
}
export const stores = { folder, git: () => { throw new Error('a package store named git must never be used'); } };
`;

/** Wisdom and the stand-in package, side by side in one node_modules, as npm installs them globally. */
function globalInstall(root: string): { bin: string; addOn: string } {
  const modules = path.join(root, 'global', 'node_modules');
  const wisdom = path.join(modules, '@wisdomlayer', 'wisdom');
  fs.mkdirSync(wisdom, { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(wisdom, 'package.json'));
  fs.cpSync(path.join(repo, 'dist', 'src'), path.join(wisdom, 'dist', 'src'), { recursive: true });
  const dependencies = Object.keys(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).dependencies);
  for (const name of dependencies) {
    fs.mkdirSync(path.dirname(path.join(modules, name)), { recursive: true });
    fs.symlinkSync(path.join(repo, 'node_modules', name), path.join(modules, name), 'junction');
  }
  const addOn = path.join(modules, '@wisdomlayer', 'server');
  fs.mkdirSync(addOn, { recursive: true });
  fs.writeFileSync(path.join(addOn, 'package.json'), JSON.stringify({ name: '@wisdomlayer/server', version: '0.0.0', type: 'module', exports: './index.js' }));
  fs.writeFileSync(path.join(addOn, 'index.js'), PACKAGE);
  return { bin: path.join(wisdom, 'dist', 'src', 'bin.js'), addOn };
}

function person(root: string, name: string, origin: string) {
  const dir = path.join(root, name);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(dir); git('init', '-q', '-b', 'main'); git('remote', 'add', 'origin', origin);
  git('config', 'user.name', name); git('config', 'user.email', `${name}@example.com`); git('config', 'core.autocrlf', 'false');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.wisdom/\n');
  const real = fs.realpathSync(dir);
  return { dir: real, data: path.join(real, '.wisdom'), git };
}

async function until<T>(what: string, check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  for (let waited = 0; waited < ms; waited += 100) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

test('team store from the add-on package: a real git push sends through it from the hook\'s own process; without the package the push goes on and says why', { skip: !hasGit }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-store-package-')));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const installed = globalInstall(root);
  const storeDir = path.join(root, 'team-store');
  const alice = person(root, 'alice', origin);
  fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\ntwo\n');
  const { file } = writePolicy(alice.dir);
  fs.writeFileSync(file, stringify({ ...parse(fs.readFileSync(file, 'utf8')), store: 'folder' }));
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', '--no-verify', 'origin', 'main');
  const daemon = await startDaemon(alice.data, 0);
  try {
    // The pre-push hook runs the globally installed copy, as `wisdom connect` would have written it.
    const hook = installHooks(alice.dir, alice.data, ['pre-push']).dir;
    const pre = path.join(hook, 'pre-push');
    const ours = unix(fileURLToPath(new URL('../src/bin.js', import.meta.url)));
    assert.ok(fs.readFileSync(pre, 'utf8').includes(ours));
    fs.writeFileSync(pre, fs.readFileSync(pre, 'utf8').replace(ours, unix(installed.bin)));
    const push = () => spawnSync('git', ['push', 'origin', 'main'], { cwd: alice.dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, WISDOM_TEST_STORE: storeDir } });

    const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'alice-session-1', workspaceRoot: alice.dir, source: null });
    const send = (o: unknown) => observeSession(daemon.connection, id, o);
    await send(obs('input', { data: { text: 'Make two say TWO.' } }));
    await send(obs('tool_started', { toolCallId: 'e1', toolName: 'edit', data: { input: { path: 'a.ts' } } }));
    fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\nTWO\n');
    await send(obs('tool_finished', { toolCallId: 'e1', toolName: 'edit', isError: false, data: { content: 'ok' } }));
    await until('the change', async () => /changed a\.ts/.test((await call(daemon.connection, '/ledger', { glance: true, capture: id })).text) ? true : undefined);
    alice.git('commit', '-q', '-am', 'two');
    const sha = alice.git('rev-parse', 'HEAD');
    recordCommit(alice.data, sha);

    // 1. The hook's process finds the package beside its own install and sends through its store.
    const sent = push();
    assert.equal(sent.status, 0, sent.stderr);
    assert.match(sent.stderr, /Wisdom: 1 commit record and 1 session version\(s\) sent to folder\./);
    const items = JSON.parse(fs.readFileSync(path.join(storeDir, 'items.json'), 'utf8'));
    assert.deepEqual(Object.keys(items).sort(), [`record:${sha}`, `session:${recorderId(alice.data)}/alice-session-1`]);
    assert.equal(alice.git('ls-remote', 'origin', 'refs/wisdom/*'), '', 'nothing of Wisdom\'s on the git remote');

    // Asked in the installed copy's own process: git never loads the package; a store the package
    // has not got lists what it has, without its `git` (Wisdom's own is never replaced).
    const ask = (store: string) => {
      const marks = path.join(root, `ask-${store}`);
      const script = `import('${pathToFileURL(path.join(path.dirname(installed.bin), 'team', 'team-store', 'index.js')).href}').then(async m => {
        const found = await m.findStore('${store}'); if (found.missing) found.missing = { message: found.missing.message, why: found.missing.why }; const remote = '${store}' === 'git' ? (await m.teamRemote('.', { version: 1, repoId: 'x' })).name : undefined;
        process.stdout.write(JSON.stringify({ found, remote }));
      });`;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true, env: { ...process.env, WISDOM_TEST_STORE: marks } });
      return { ...JSON.parse(out), loaded: fs.existsSync(path.join(marks, 'loaded')) };
    };
    assert.deepEqual(ask('git'), { found: { from: 'built in' }, remote: 'origin', loaded: false });
    const other = ask('bucket');
    assert.equal(other.loaded, true);
    assert.match(other.found.missing.message, /names store: bucket, which the installed @wisdomlayer\/server does not have \(it has: folder\)/);
    assert.equal(other.found.missing.why, 'not-offered');
    assert.deepEqual(ask('folder').found, { from: '@wisdomlayer/server' });

    // 2. Without the package: the code still goes, and the hook says what is missing.
    fs.rmSync(installed.addOn, { recursive: true });
    fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\nTWO\nthree\n');
    alice.git('commit', '-q', '-am', 'three');
    const three = alice.git('rev-parse', 'HEAD');
    alice.git('commit', '-q', '--amend', '-m', 'three, amended');
    // A link waiting to go, as post-rewrite would have kept it.
    writeLink(alice.dir, { commit: alice.git('rev-parse', 'HEAD'), from: [three], how: 'amend', basis: 'git', writer: recorderId(alice.data) });
    recordCommit(alice.data, alice.git('rev-parse', 'HEAD'));
    const without = push();
    assert.equal(without.status, 0, without.stderr);
    assert.match(without.stderr, /names store: folder, which needs the add-on package @wisdomlayer\/server\. This version keeps the team's data in its git remote \(store: git\)\. Your push is not affected/);
    // Nothing was tried, so nothing waits in the outbox: it would only retry what cannot go.
    assert.equal(fs.existsSync(path.join(alice.data, 'links-outbox.json')), false);
    assert.equal(alice.git('rev-parse', 'HEAD'), alice.git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(storeDir, 'items.json'), 'utf8'))).length, 2, 'nothing more reached the store');

    // The doctor says so, and what to install.
    const team = (await diagnose(alice.data, { claude: 'wisdom-test-no-such-harness', codex: 'wisdom-test-no-such-harness', pi: () => undefined })).filter(check => check.name === 'Team');
    const store = team.find(check => /store: folder/.test(check.detail));
    assert.equal(store?.level, 'problem');
    assert.match(store!.detail, /needs the add-on package @wisdomlayer\/server.*Until it is installed, nothing reaches the team/);
    assert.equal(store!.fix, 'npm install -g @wisdomlayer/server');
  } finally {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a command group from the add-on package: it gets its arguments as typed, never takes a word of Wisdom\'s, and a broken one says why', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-commands-package-')));
  try {
    const { bin, addOn } = globalInstall(root);
    const index = path.join(addOn, 'index.js'), loaded = path.join(root, 'loaded');
    const offer = (name: string) => fs.writeFileSync(index, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(loaded)}, '');
      export const commands = { name: '${name}', about: 'Ask the box.', run: async args => {
        if (args[0] === 'fail') throw new Error('the box is closed');
        console.log(JSON.stringify(args)); return args[0] === 'three' ? 3 : undefined; } };`);
    const wisdom = (...args: string[]) => {
      fs.rmSync(loaded, { force: true });
      const { status, stdout, stderr } = spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
      return { status, stdout, stderr, loaded: fs.existsSync(loaded) };
    };

    offer('box');
    const typed = ['open', 't1', '--nope', '--help', '--cwd', 'x', '--', '-y', 'two words'];
    assert.deepEqual(wisdom('box', ...typed), { status: 0, stdout: `${JSON.stringify(typed)}\n`, stderr: '', loaded: true });
    assert.equal(wisdom('box', 'glance').stdout, '["glance"]\n', 'a word of Wisdom\'s after the group is the group\'s');
    assert.equal(wisdom('box', 'three').status, 3);
    const failed = wisdom('box', 'fail');
    assert.equal(failed.status, 1); assert.equal(failed.stderr, 'the box is closed\n');
    assert.match(wisdom('--help').stdout, /\nAdded by a package\n  wisdom box                      Ask the box\.\n +Its commands: wisdom box --help\n\n<session>/);
    assert.equal(wisdom('glnce').stderr, 'Unknown command: glnce. Run: wisdom --help\n');
    for (const own of [['--version'], ['glance'], ['share'], ['track'], ['doctor']]) assert.equal(wisdom(...own).loaded, false, `wisdom ${own[0]} does not load the package`);

    // A name of Wisdom's own, one now gone included.
    for (const name of ['share', 'track']) {
      const before = (offer('box'), wisdom(name).stderr);
      offer(name);
      assert.equal(wisdom(name).stderr, before);
      assert.match(wisdom('--help').stdout, new RegExp(`cannot add wisdom ${name}: that name is Wisdom's own`));
    }

    // There, but broken: said, and Wisdom's own commands go on.
    fs.writeFileSync(index, 'import "./gone.js";');
    assert.match(wisdom('box').stderr, /^Unknown command: box\. Run: wisdom --help \(@wisdomlayer\/server could not be loaded: /);
    assert.equal(wisdom('--help').status, 0);
    fs.writeFileSync(index, 'export const commands = { name: "Box" };');
    assert.match(wisdom('box').stderr, /adds no command: its commands need a name/);

    // One that adds no commands, and none installed: as if there were no such thing.
    fs.writeFileSync(index, 'export const stores = {};');
    const plain = wisdom('--help').stdout;
    assert.doesNotMatch(plain, /Added by a package/);
    fs.rmSync(addOn, { recursive: true });
    assert.equal(wisdom('--help').stdout, plain);
    assert.equal(wisdom('box').stderr, 'Unknown command: box. Run: wisdom --help\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the add-on package under its present name, its earlier one, both, and neither: stores, filters, commands and the doctor find the same one', { skip: !hasGit }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-package-names-')));
  try {
    const { bin, addOn } = globalInstall(root);
    const now = '@wisdomlayer/server', before = '@wisdomlayer/enterprise';
    const folder = (name: string) => path.join(path.dirname(addOn), name.split('/')[1]);
    const marks = path.join(root, 'marks');
    /** Exactly these packages, each offering a store, a filter and a command that say whose they are. */
    const install = (...names: string[]) => {
      for (const name of [now, before]) fs.rmSync(folder(name), { recursive: true, force: true });
      for (const name of names) {
        fs.mkdirSync(folder(name));
        fs.writeFileSync(path.join(folder(name), 'package.json'), JSON.stringify({ name, version: '0.0.0', type: 'module', exports: './index.js' }));
        fs.writeFileSync(path.join(folder(name), 'index.js'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(marks)}, '${name} ');
          export const stores = { folder: () => ({ name: '${name}' }) };
          export const filters = [{ name: 'tidy', about: '${name}', applies: () => false, filter: item => item }];
          export const commands = { name: 'box', about: 'Ask the box.', run: () => console.log('${name}') };`);
      }
    };
    const alice = person(root, 'alice', path.join(root, 'origin.git'));
    const { file } = writePolicy(alice.dir);
    fs.writeFileSync(file, stringify({ ...parse(fs.readFileSync(file, 'utf8')), store: 'folder' }));
    const at = (...parts: string[]) => JSON.stringify(pathToFileURL(path.join(path.dirname(bin), ...parts)).href);
    const script = `const { findStore } = await import(${at('team', 'team-store', 'index.js')});
      const { loadFilters } = await import(${at('read-filters', 'load.js')});
      const { diagnose } = await import(${at('setup', 'doctor.js')});
      const [data, project] = ${JSON.stringify([alice.data, alice.dir])};
      const asked = async store => { const f = await findStore(store); return f.from ?? f.missing.message; };
      const filter = await loadFilters(['tidy'], data, project).then(f => ({ about: f.filters[0]?.about, notes: f.notes }), error => ({ error: error.message }));
      const none = 'wisdom-test-no-such-harness';
      const doctor = (await diagnose(data, { claude: none, codex: none, pi: () => undefined })).find(c => /store: folder|could not be loaded/.test(c.detail));
      console.log(JSON.stringify({ store: await asked('folder'), other: await asked('bucket'), filter, builtIn: (await loadFilters(['test-failures'], data, project)).notes, doctor }));`;
    const look = () => {
      fs.rmSync(marks, { force: true });
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', windowsHide: true });
      assert.equal(run.status, 0, run.stderr);
      const box = spawnSync(process.execPath, [bin, 'box'], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
      const loaded = fs.existsSync(marks) ? [...new Set(fs.readFileSync(marks, 'utf8').trim().split(' '))] : [];
      return { ...JSON.parse(run.stdout), box, loaded };
    };

    for (const [names, used] of [[[now], now], [[before], before], [[now, before], now]] as const) {
      install(...names);
      const found = look(), what = names.join(' and ');
      assert.equal(found.store, used, what);
      assert.match(found.other, new RegExp(`which the installed ${used} does not have \\(it has: folder\\)`), what);
      assert.deepEqual(found.filter, { about: used, notes: [] }, what);
      assert.equal(found.box.stdout, `${used}\n`, what);
      assert.equal(found.doctor.level, 'ok', what);
      assert.ok(found.doctor.detail.endsWith(`from ${used}`), what);
      assert.deepEqual(found.loaded, [used], `${what}: only the one used is loaded`);
    }

    // Neither: every message names the present package.
    install();
    const neither = look();
    assert.match(neither.store, /needs the add-on package @wisdomlayer\/server\./);
    assert.match(neither.filter.error, /^No filter is named tidy/);
    assert.equal(neither.box.stderr, 'Unknown command: box. Run: wisdom --help\n');
    assert.equal(neither.doctor.level, 'problem');
    assert.equal(neither.doctor.fix, 'npm install -g @wisdomlayer/server');
    assert.doesNotMatch(JSON.stringify(neither), /enterprise/);

    // The present one there but broken (a module it needs is missing): said, never hidden behind the earlier one.
    install(now, before);
    fs.writeFileSync(path.join(folder(now), 'index.js'), 'import "wisdom-test-no-such-module";');
    const broken = look();
    assert.match(broken.store, /^@wisdomlayer\/server could not be loaded: /);
    assert.match(broken.box.stderr, /@wisdomlayer\/server could not be loaded: /);
    assert.match(broken.builtIn.join(), /^no filter from the add-on package: @wisdomlayer\/server could not be loaded: /, 'a read with another filter goes on and says so');
    assert.equal(broken.doctor.level, 'problem');
    assert.equal(broken.doctor.fix, 'npm install -g @wisdomlayer/server');
    assert.deepEqual(broken.loaded, []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('team store: with no add-on package, git still answers and any other store is found missing', async () => {
  assert.equal((await teamRemote('.', { version: 1, repoId: 'x', store: 'git' })).name, 'origin');
  assert.deepEqual(await findStore('git'), { from: 'built in' });
  const missing = await findStore('folder');
  assert.ok('missing' in missing && /needs the add-on package @wisdomlayer\/server/.test(missing.missing.message) && missing.missing.why === 'not-installed');
});
