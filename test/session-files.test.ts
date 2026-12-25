import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FolderFiles, forgetPayloads, keptPayloads, MemoryFiles, readingOnce, SESSION_FILE, type SessionFiles } from '../src/storage/session-files.js';
import { cutSegment, joinSegments, startState, writeJoined, type SessionSource } from '../src/session-log/index.js';
import type { LedgerRecord, Manifest } from '../src/core/schema.js';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const ref = 'a'.repeat(64);

/** Every TypeScript file under src/, relative, with / separators. */
function sources(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(path.join(dir, entry.name))
    : entry.name.endsWith('.ts') ? [path.relative(SRC, path.join(dir, entry.name)).replaceAll('\\', '/')] : []);
}

test('only the seam and recording name a path to a session\'s payloads, transcript copy or subagent files', () => {
  // Recording writes its own folder (the folder adapter's other side); the transcript view names
  // the copy's path for `wisdom clone`, which reads it through FolderFiles.
  const allowed = new Set(['storage/session-files.ts', 'storage/ledger.ts', 'record/captures.ts', 'read/views.ts']);
  const pattern = /path\.join\([^)]*('payloads'|'subagents'|native-session)|\.mirror\b|'native-session\.jsonl'/;
  const found = sources().filter(file => !allowed.has(file) && pattern.test(fs.readFileSync(path.join(SRC, file), 'utf8')));
  assert.deepEqual(found, []);
  const views = fs.readFileSync(path.join(SRC, 'read/views.ts'), 'utf8').split('\n').filter(line => pattern.test(line));
  assert.equal(views.length, 1, 'views.ts names the transcript copy once, for clone');
});

/** The same files behind both adapters answer the same. */
function both(files: Record<string, string>): [string, SessionFiles][] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-files-'));
  const folder = new FolderFiles(dir);
  for (const [name, text] of Object.entries(files)) folder.write(name, Buffer.from(text));
  return [['folder', folder], ['memory', new MemoryFiles(files)]];
}

test('the folder and the memory adapters read the same: whole files, ranges, subagents, missing files', () => {
  for (const [kind, files] of both({ [`payloads/${ref}`]: '{"text":"hi"}', 'native-session.jsonl': 'one\ntwo\n', 'subagents/agent-k.jsonl': 'kid\n' })) {
    assert.equal(files.exists(), true, kind);
    assert.equal(files.read(`payloads/${ref}`).toString(), '{"text":"hi"}', kind);
    assert.equal(files.range('native-session.jsonl', 4, 4).toString(), 'two\n', kind);
    assert.deepEqual([...files.range('native-session.jsonl', 6, 4)], [...Buffer.from('o\n'), 0, 0], `${kind}: bytes past the end read as zeros`);
    assert.deepEqual(files.subagents(), ['subagents/agent-k.jsonl'], kind);
    assert.equal(files.has('subagents/agent-x.jsonl'), false, kind);
    assert.throws(() => files.read('subagents/agent-x.jsonl'), (error: any) => error.code === 'ENOENT', kind);
    assert.throws(() => files.read('../ledger.sqlite'), /Not a file of a session/, kind);
    assert.throws(() => files.write('info.json', Buffer.from('{}')), /will not write/, kind);
    assert.throws(() => files.write('subagents/../../x.jsonl', Buffer.from('')), /will not write|Not a file/, kind);
  }
  assert.equal(new FolderFiles(path.join(os.tmpdir(), 'wisdom-no-such-session')).exists(), false);
  assert(SESSION_FILE.test(`payloads/${ref}`) && !SESSION_FILE.test('payloads/x'));
});

test('a log cut from one place and written into another holds the same files', () => {
  const manifest = { schemaVersion: 1, captureId: 's' } as Manifest;
  const records: LedgerRecord[] = [
    { schemaVersion: 1, id: 'r1', captureId: 's', seq: 1, observedAt: '', type: 'input', summary: '', dataRef: ref },
    { schemaVersion: 1, id: 'r2', captureId: 's', seq: 2, observedAt: '', type: 'source_record', summary: '', sourceOffset: 0, sourceLength: 4 },
  ];
  const from = new MemoryFiles({ [`payloads/${ref}`]: '{"text":"hi"}', 'native-session.jsonl': 'one\ntwo\n', 'subagents/agent-k.jsonl': 'kid\n' });
  const source: SessionSource = { session: { captureId: 's' }, manifest, records, subagents: from.subagents(), read: f => from.has(f) ? from.read(f) : undefined };
  const joined = joinSegments([cutSegment(source, startState({ captureId: 's' }))!.text]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-files-'));
  const to = new FolderFiles(dir);
  writeJoined(joined, to);
  assert.equal(to.read(`payloads/${ref}`).toString(), '{"text":"hi"}');
  assert.equal(to.read('native-session.jsonl').toString(), 'one\n', 'the transcript up to what the records name');
  assert.equal(to.read('subagents/agent-k.jsonl').toString(), 'kid\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Each time a file was opened while `run` ran. (Node's readFileSync may open through openSync: once, not twice.) */
function opened(run: () => void): string[] {
  const names: string[] = [];
  const { openSync, readFileSync } = fs;
  fs.openSync = ((file: string, ...rest: any[]) => { names.push(path.basename(file)); return (openSync as any)(file, ...rest); }) as typeof fs.openSync;
  fs.readFileSync = ((file: string, ...rest: any[]) => { const before = names.length; const bytes = (readFileSync as any)(file, ...rest); names.splice(before, Infinity, path.basename(file)); return bytes; }) as typeof fs.readFileSync;
  try { run(); } finally { Object.assign(fs, { openSync, readFileSync }); }
  return names;
}

test('a payload is opened once and remembered, but never after it is gone or changed', () => {
  forgetPayloads();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-files-'));
  const files = new FolderFiles(dir), name = `payloads/${ref}`, file = path.join(dir, name);
  files.write(name, Buffer.from('first'));
  assert.deepEqual(opened(() => { for (let i = 0; i < 3; i++) assert.equal(files.read(name).toString(), 'first'); }), [ref]);

  fs.writeFileSync(file, 'other');
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(files.read(name).toString(), 'other', 'the same size, written later');

  fs.rmSync(file);
  assert.throws(() => files.read(name), (error: any) => error.code === 'ENOENT');
  assert.deepEqual(keptPayloads().files, [], 'and it is not kept');

  files.write(name, Buffer.from('again'));
  files.read(name);
  forgetPayloads();
  assert.deepEqual(keptPayloads(), { files: [], bytes: 0, most: keptPayloads().most });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the memory of payloads stays within its limit: the oldest go first, a huge one is never kept', () => {
  forgetPayloads();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-files-'));
  const files = new FolderFiles(dir), { most } = keptPayloads(), size = Math.floor(most / 10);
  const names = Array.from({ length: 12 }, (_, i) => `payloads/${i.toString(16).padStart(64, '0')}`);
  for (const name of names) files.write(name, Buffer.alloc(size));
  for (const name of names.slice(0, 10)) files.read(name);
  files.read(names[0]); // used again, so it is the newest
  for (const name of names.slice(10)) files.read(name);
  const kept = keptPayloads();
  assert.equal(kept.bytes, kept.files.length * size);
  assert.ok(kept.bytes <= most);
  assert.deepEqual(kept.files.map(file => path.basename(file)), [...names.slice(3, 10), names[0], ...names.slice(10)].map(name => path.basename(name)));
  files.write(names[1], Buffer.alloc(size * 5));
  assert.equal(files.read(names[1]).length, size * 5);
  assert.ok(!keptPayloads().files.some(file => file.endsWith(path.basename(names[1]))));
  forgetPayloads();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('one read opens a transcript once and closes it, also when the read fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-files-'));
  const files = new FolderFiles(dir);
  files.write('native-session.jsonl', Buffer.from('one\ntwo\n'));
  const both = () => [files.range('native-session.jsonl', 0, 4).toString(), files.range('native-session.jsonl', 4, 4).toString()];
  assert.equal(opened(() => assert.deepEqual(readingOnce(() => readingOnce(both)), ['one\n', 'two\n'])).length, 1);
  assert.throws(() => readingOnce(() => { both(); throw new Error('stopped'); }), /stopped/);
  assert.equal(opened(both).length, 2, 'outside a read, nothing stays open');
  fs.rmSync(dir, { recursive: true });
  assert.equal(fs.existsSync(dir), false);
});
