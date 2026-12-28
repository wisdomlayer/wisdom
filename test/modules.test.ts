/** How the source files load. Each must load by itself, whichever a process starts from: a circle
 * of imports works from one entry point and fails from another. And what only sends a request to
 * the daemon (every hook, on every tool call) must not load the daemon. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const name = (file: string) => path.relative(src, file).replaceAll('\\', '/');
/** The two entry points run a command as they load. */
const entries = new Set(['bin.js', 'cli.js']);
const modules = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).map(file => path.join(src, file))
  .filter(file => file.endsWith('.js') && !entries.has(name(file)));

/** A worker has a module graph of its own, as a new process does. */
function loadAlone(file: string): Promise<string | undefined> {
  return new Promise(resolve => {
    const worker = new Worker(`import(${JSON.stringify(pathToFileURL(file).href)}).then(() => process.exit(0), error => { throw error; });`, { eval: true });
    let failed: string | undefined;
    worker.once('error', error => { failed = String(error); });
    worker.once('exit', () => resolve(failed));
  });
}

test('every source file loads by itself', async () => {
  assert.ok(modules.length > 50, 'the source files were found');
  const failures: string[] = [];
  const queue = [...modules];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let file = queue.pop(); file; file = queue.pop()) {
      const failed = await loadAlone(file);
      if (failed) failures.push(`${name(file)}: ${failed}`);
    }
  }));
  assert.deepEqual(failures.sort(), []);
});

/** Every file a module's static imports lead to. */
function reaches(entry: string): Set<string> {
  const seen = new Set<string>(), todo = [path.join(src, entry)];
  for (let file = todo.pop(); file; file = todo.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, to] of fs.readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s(?:[^'"]*?\sfrom\s)?['"](\.[^'"]+)['"]/gm)) todo.push(path.resolve(path.dirname(file), to!));
  }
  return new Set([...seen].map(name));
}

test('the daemon\'s client and the hooks load neither the daemon nor its storage', () => {
  assert.ok(reaches('service/daemon.js').has('storage/database.js'), 'the walk follows imports');
  for (const entry of ['service/client.js', 'harnesses/claude-code/hook.js', 'harnesses/codex/hook.js', 'harnesses/pi/extension.js']) {
    const heavy = [...reaches(entry)].filter(file => /^(service\/daemon|storage\/|read\/|team\/|setup\/)/.test(file));
    assert.deepEqual(heavy, [], entry);
  }
});

test('hooks, glance and open do not load zod: it takes longer than all the rest', () => {
  for (const entry of ['service/client.js', 'harnesses/claude-code/hook.js', 'harnesses/codex/hook.js', 'harnesses/pi/extension.js', 'read-command.js']) {
    const loads = [...reaches(entry)].filter(file => /^import\s[^;]*['"]zod['"]/m.test(fs.readFileSync(path.join(src, file), 'utf8')));
    assert.deepEqual(loads, [], entry);
  }
});

test('glance and open load neither the daemon, the MCP library nor what answers the read', () => {
  const heavy = [...reaches('read-command.js')].filter(file => /^(cli|service\/(daemon|mcp)|read\/|record\/|setup\/|share\/)/.test(file));
  assert.deepEqual(heavy, []);
  assert.ok(![...reaches('cli.js')].includes('service/mcp.js'), 'only wisdom mcp loads the MCP library');
});

test('the library another program loads brings in no daemon, recording, setup or commands', () => {
  const heavy = [...reaches('library.js')].filter(file => /^(cli|bin|read-command|service\/|record\/(?!workspace)|setup\/|share\/(?!sharefile)|read-filters\/load)/.test(file)); // workspace: only for the names it leaves out
  assert.deepEqual(heavy, []);
});
