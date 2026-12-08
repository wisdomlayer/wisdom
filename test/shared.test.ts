import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { call } from '../src/service/client.js';
import { startDaemon, type Connection } from '../src/service/daemon.js';
import { chooseSource, type HandoffSession } from '../src/sessions/handoff.js';
import { draftShare, writeShare } from '../src/share/share.js';
import { SharedLibrary } from '../src/share/shared.js';
import { marker } from '../src/core/paths.js';

const bin = fileURLToPath(new URL('../src/bin.js', import.meta.url));
const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';

function project(name: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wisdom-${name}-`)));
  const data = path.join(root, '.wisdom');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, marker), JSON.stringify({ project: root }));
  return { root, data };
}

/** A sender's project with one session, shared with its secret redacted. */
async function shareFrom(sessionId = 'sent-session') {
  const sender = project('sender');
  const daemon = await startDaemon(sender.data, 0);
  const send = (type: string, extra: Record<string, unknown>) => call(daemon.connection, '/observe', { harness: 'claude-code', cwd: sender.root,
    observation: { observationId: randomUUID(), sessionId, type, ...extra } });
  await send('input', { data: { text: 'Fix the login test.' } });
  await send('tool_started', { toolCallId: 'b1', toolName: 'Bash', data: { input: { command: 'npm test' } } });
  await send('tool_finished', { toolCallId: 'b1', toolName: 'Bash', isError: true, data: { response: { stdout: `failed with key ${secret}` } } });
  const draft = await draftShare(daemon.connection, [sessionId]);
  const file = path.join(sender.root, 'out.wisdom-share');
  writeShare(draft, draft.findings, file);
  return { sender, daemon, file };
}

const glance = async (c: Connection, capture?: string): Promise<string> => (await call(c, '/ledger', { ...(capture ? { capture } : {}), glance: true })).text;
const cleanup = async (...items: ({ close: () => Promise<void> } | { root: string })[]) => {
  for (const item of items) 'close' in item ? await item.close() : fs.rmSync(item.root, { recursive: true, force: true });
};

test('a teammate imports a shared file and reads it like their own, labelled and read-only', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('receiver');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    const c = daemon.connection;
    const imported = await call(c, '/import', { file });
    assert.equal(imported.added, true);
    assert.deepEqual(imported.sessions.map((s: any) => [s.captureId, s.turns]), [['sent-session', 1]]);
    assert.equal(imported.shared.project, path.basename(sender.root));

    const list = await glance(c);
    assert.match(list, /^shared with you · 1, read-only$/m);
    assert.match(list, new RegExp(`^sent-session  claude-code  .+  1 turn  from ${path.basename(sender.root)}, shared `, 'm'));

    const header = await glance(c, 'sent-session');
    assert.match(header, new RegExp(`^shared copy from ${path.basename(sender.root)}, shared .+ · read-only, as recorded on the sender's machine$`, 'm'));
    assert.match(header, /^redacted by sender ×1$/m);
    assert.doesNotMatch(header, /resume with/);
    const turn = (await call(c, '/ledger', { capture: 'sent-session', open: 't1' })).text;
    assert.match(turn, /\[redacted by sender: openai-key\]/);
    assert(!turn.includes(secret));

    const { sessions } = await call(c, '/view', { view: 'shared' });
    assert.equal(sessions[0].shared.project, path.basename(sender.root));
    assert.equal(sessions[0].resume, undefined, 'a shared session has no resume command');
    const events = await call(c, '/view', { view: 'capture', captureId: 'sent-session' });
    assert(events.events.some((e: any) => e.type === 'tool_finished' && e.isError));

    const again = await call(c, '/import', { file });
    assert.equal(again.added, false, 'the same file imported twice is one copy');
    assert.equal(fs.readdirSync(path.join(receiver.data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory()).length, 1);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('wisdom import says what it imported, and that it is read-only', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('cli-import');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    // The daemon runs in this process, so the CLI must not block its event loop.
    const run = () => new Promise<string>(resolve => execFile(process.execPath, [bin, 'import', file], { cwd: receiver.root }, (e, out, err) => resolve(e ? err : out)));
    assert.equal(await run(), [
      `Imported 1 shared session from ${path.basename(sender.root)}, shared ${/shared (\S+ \S+Z)/.exec(await glance(daemon.connection, 'sent-session'))?.[1] ?? ''}:`,
      '  sent-session  claude-code  1 turn, copy ~1',
      'The sender redacted 1 value.',
      "Read-only, as recorded on the sender's machine. Read it with: wisdom glance sent-session",
      '',
    ].join('\n'));
    assert.match(await run(), /^Nothing new from .+:\n {2}sent-session {2}claude-code {2}already here as ~1\n/);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('shared copies survive a daemon restart, and a cut-off import is never read', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('restart');
  let daemon = await startDaemon(receiver.data, 0);
  try {
    await call(daemon.connection, '/import', { file });
    fs.mkdirSync(path.join(receiver.data, 'shared', 'half.importing'));
    fs.writeFileSync(path.join(receiver.data, 'shared', 'half.importing', 'info.json'), '{}');
    await daemon.close();
    daemon = await startDaemon(receiver.data, 0);
    assert.match(await glance(daemon.connection), /^shared with you · 1, read-only$/m);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('a file dropped into the shared folder is imported by itself, once it stops changing', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('drop');
  const library = new SharedLibrary(path.join(receiver.data, 'shared'));
  try {
    fs.mkdirSync(library.dir, { recursive: true });
    const dropped = path.join(library.dir, 'from-alex.wisdom-share');
    fs.copyFileSync(file, dropped);
    library.poll(Date.now());
    assert.equal(library.all.length, 0, 'a file still being written is left alone');
    library.poll(Date.now() + 10_000);
    assert.equal(library.all.length, 1);
    assert(!fs.existsSync(dropped), 'the dropped file is moved into its copy');

    fs.writeFileSync(path.join(library.dir, 'broken.wisdom-share'), 'not a share');
    library.poll(Date.now() + 20_000);
    assert(fs.existsSync(path.join(library.dir, 'broken.wisdom-share.rejected')));
  } finally { library.close(); await cleanup(senderDaemon, receiver, sender); }
});

test('opening an imported copy writes nothing, so removing it right after does not race a scanner', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('nowrite');
  try {
    const first = new SharedLibrary(path.join(receiver.data, 'shared'));
    const { store } = first.import(file);
    first.close();
    const db = path.join(store.dataDir, 'ledger.sqlite');
    const before = fs.readFileSync(db);
    const again = new SharedLibrary(path.join(receiver.data, 'shared'));
    again.sessions();
    again.close();
    assert(fs.readFileSync(db).equals(before), 'open and close left the file as it was');
  } finally { await cleanup(senderDaemon, receiver, sender); }
});

test('a removal cut short is finished later; a copy imported by hand is never touched', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const other = await shareFrom('hand-session');
  const receiver = project('halfremoved');
  const dir = path.join(receiver.data, 'shared');
  try {
    const library = new SharedLibrary(dir);
    const team = library.import(file).store.shared.shareId;
    const byHand = library.import(other.file).store.shared.shareId;
    library.close();
    // Live test 7.2: the delete stopped after info.json, leaving the session's ledger behind.
    fs.rmSync(path.join(dir, team, 'info.json'));
    const reopened = new SharedLibrary(dir);
    try {
      assert.deepEqual(fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(), [byHand], 'the half-removed folder is finished when the library opens');
      assert.deepEqual(reopened.all.map(s => s.shared.shareId), [byHand]);
      assert.deepEqual(reopened.pending, []);
    } finally { reopened.close(); }

    // A file held open: on Windows the delete fails, the copy stays pending and is not called
    // removed; the next fetch (finishRemovals) deletes it once the file is free.
    const library2 = new SharedLibrary(dir);
    const again = library2.import(file).store.shared.shareId;
    const { DatabaseSync } = await import('node:sqlite');
    const holder = new DatabaseSync(path.join(dir, again, 'ledger.sqlite'));
    holder.prepare('SELECT count(*) FROM records').get();
    const gone = library2.remove(again);
    if (process.platform === 'win32') {
      assert.equal(gone, false, 'not reported removed while its folder is there');
      assert.deepEqual(library2.pending, [again]);
      assert(fs.existsSync(path.join(dir, again)));
    } else assert.equal(gone, true);
    holder.close();
    library2.finishRemovals();
    assert.deepEqual(library2.pending, []);
    assert.deepEqual(fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(), [byHand]);
    library2.close();
  } finally { await cleanup(senderDaemon, other.daemon, receiver, sender, other.sender); }
});

test('a share file that names a path outside its own folder is refused, and nothing is written', async () => {
  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('unsafe');
  const library = new SharedLibrary(path.join(receiver.data, 'shared'));
  try {
    const lines = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trimEnd().split('\n');
    const index = lines.findIndex(line => line.includes('"kind":"file"'));
    lines[index] = lines[index]!.replace(/"path":"[^"]+"/, '"path":"../../escaped.txt"');
    const crafted = path.join(receiver.root, 'crafted.wisdom-share');
    fs.writeFileSync(crafted, zlib.gzipSync(lines.join('\n') + '\n'));
    assert.throws(() => library.import(crafted), /holds a file Wisdom will not write: "sent-session\/\.\.\/\.\.\/escaped\.txt"/);
    assert(!fs.existsSync(path.join(receiver.data, 'escaped.txt')) && !fs.existsSync(path.join(receiver.root, 'escaped.txt')));
    assert.equal(library.all.length, 0);
  } finally { library.close(); await cleanup(senderDaemon, receiver, sender); }
});

test('your own session imported back is not copied: reads show your own recording', async () => {
  const { sender, daemon, file } = await shareFrom();
  try {
    const imported = await call(daemon.connection, '/import', { file });
    assert.equal(imported.added, false);
    assert.deepEqual(imported.sessions.map((s: any) => [s.captureId, s.state]), [['sent-session', 'yours']]);
    assert(!fs.existsSync(path.join(sender.data, 'shared')) || !fs.readdirSync(path.join(sender.data, 'shared'), { withFileTypes: true }).some(e => e.isDirectory()));
    const header = await glance(daemon.connection, 'sent-session');
    assert.match(header, /^resume with: claude --resume sent-session \(in .*\)$/m);
    assert.doesNotMatch(header, /shared copy/);
  } finally { await cleanup(daemon, sender); }
});

test('handoff reads a shared session only when named, and never resumes one', async () => {
  const session = (captureId: string, lastObservedAt: string, shared?: object): HandoffSession =>
    ({ captureId, harness: 'claude-code', status: 'closed', lastObservedAt, tokens: { total: 0 }, shared });
  assert.equal(chooseSource([session('mine', '2026-01-01'), session('theirs', '2026-01-09', {})], { harness: 'codex' })?.captureId, 'mine');

  const { sender, daemon: senderDaemon, file } = await shareFrom();
  const receiver = project('handoff-shared');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    await call(daemon.connection, '/import', { file });
    // The daemon runs in this process, so the CLI must not block its event loop.
    const stderr = await new Promise<string>(resolve => execFile(process.execPath, [bin, 'handoff', 'sent-session'], { cwd: receiver.root }, (_e, _o, err) => resolve(err)));
    assert.match(stderr, /^A shared session is read-only, so it cannot be resumed\. Start a new one that reads it: wisdom handoff claude\|codex\|pi --source sent-session/);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('a short ID names one session across your own and every copy; two copies of one session open the fuller one', async () => {
  // Two exports of one session (issue 46): the second, made after another turn, holds more records.
  const sender = project('two-exports');
  const senderDaemon = await startDaemon(sender.data, 0);
  const receiver = project('names');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    const say = (c: Connection, root: string, sessionId: string, text: string) => call(c, '/observe', { harness: 'claude-code', cwd: root,
      observation: { observationId: randomUUID(), sessionId, type: 'input', data: { text } } });
    const exportTo = async (name: string) => {
      const draft = await draftShare(senderDaemon.connection, ['01a25045-shared']);
      const out = path.join(sender.root, name);
      writeShare(draft, draft.findings, out);
      return out;
    };
    await say(senderDaemon.connection, sender.root, '01a25045-shared', 'First request.');
    const first = await exportTo('first.wisdom-share');
    await say(senderDaemon.connection, sender.root, '01a25045-shared', 'Second request.');
    const second = await exportTo('second.wisdom-share');
    const c = daemon.connection;
    await call(c, '/import', { file: second });
    await call(c, '/import', { file: first });

    // Both copies hold one ID, so its start names one session, read from the copy with more records.
    assert.match(await glance(c, '01a25045-s'), /^session 01a25045-shared .*\n(?:.*\n)*.*2 turns/);
    assert.match(await glance(c, '01a25045-shared'), /2 turns/);

    // A session of your own starting the same way (UUID v7 IDs share their first 8 characters
    // within a minute): the short form is refused, with each session and where it comes from.
    await say(c, receiver.root, '01a25045-mine', 'My own request.');
    const from = path.basename(sender.root);
    await assert.rejects(glance(c, '01a25045'), (error: Error) => {
      const lines = error.message.split('\n');
      assert.equal(lines[0], '"01a25045" matches 2 sessions; give more of the ID:');
      assert.match(error.message, /^ {2}01a25045-mine {2}claude-code {2}\S+ \S+Z {2}yours$/m);
      assert.match(error.message, new RegExp(`^  01a25045-shared  claude-code  \\S+ \\S+Z  shared with you from ${from}$`, 'm'));
      return true;
    });
    // Never guessed: not even your own wins a short form another session also fits.
    await assert.rejects(call(c, '/view', { view: 'capture', captureId: '01a25045' }), /matches 2 sessions/);
    assert.match(await glance(c, '01a25045-m'), /^session 01a25045-mine /);

    // A copy team fetch brought says so.
    const shareIds = fs.readdirSync(path.join(receiver.data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
    fs.writeFileSync(path.join(receiver.data, 'team-imports.json'), JSON.stringify(Object.fromEntries(shareIds.map((shareId, i) => [`t/${i}`, { commit: 'c', shareId }]))));
    await assert.rejects(glance(c, '01a25045'), /^ {2}01a25045-shared {2}claude-code {2}\S+ \S+Z {2}fetched for a commit$/m);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('each copy of a session is numbered by its records: the same is here, an older one adds nothing, a number is never reused', async () => {
  const sender = project('versions');
  const senderDaemon = await startDaemon(sender.data, 0);
  const receiver = project('versions-in');
  const dir = path.join(receiver.data, 'shared');
  const libraries: SharedLibrary[] = [];
  const open = () => { const library = new SharedLibrary(dir); libraries.push(library); return library; };
  try {
    const say = (text: string) => call(senderDaemon.connection, '/observe', { harness: 'claude-code', cwd: sender.root,
      observation: { observationId: randomUUID(), sessionId: 's-1', type: 'input', data: { text } } });
    let n = 0;
    const exportNow = async () => {
      const draft = await draftShare(senderDaemon.connection, ['s-1']);
      const out = path.join(sender.root, `${++n}.wisdom-share`);
      writeShare(draft, draft.findings, out);
      return out;
    };
    const states = (result: { sessions: { state: string; copy?: number }[] }) => result.sessions.map(s => `${s.state}${s.copy ? ` ~${s.copy}` : ''}`).join();
    await say('One.');
    const one = await exportNow();
    await new Promise(resolve => setTimeout(resolve, 5));
    const oneAgain = await exportNow();
    assert(!fs.readFileSync(one).equals(fs.readFileSync(oneAgain)), 'two exports of an unchanged session differ in bytes');
    await say('Two.');
    const two = await exportNow();

    let library = open();
    assert.equal(states(library.importByHand(one)), 'new ~1');
    assert.equal(states(library.importByHand(oneAgain)), 'here ~1', 'the same records are the same copy');
    assert.equal(states(library.importByHand(two)), 'new ~2');
    // A team fetch keeps what it brings, even records a copy here already holds; reads open the fuller copy.
    const fetched = library.import(oneAgain);
    assert.equal(states(fetched), 'new ~3');
    assert.deepEqual(library.copies('s-1').map(c => [c.n, c.records > 1]), [[1, true], [2, true], [3, true]]);
    assert.equal(library.best('s-1'), library.copies('s-1')[1].store);
    // A removed copy's number is never given again.
    assert(library.remove(fetched.store.shared.shareId));
    await say('Three.');
    assert.equal(states(library.importByHand(await exportNow())), 'new ~4');

    // Numbers survive a restart; copies from before numbers get them in the order they came.
    library.close();
    library = open();
    assert.deepEqual(library.copies('s-1').map(c => c.n), [1, 2, 4]);
    library.close();
    fs.rmSync(path.join(dir, 'copies.json'));
    assert.deepEqual(open().copies('s-1').map(c => c.n), [1, 2, 3]);

    // An older export imported after a newer one adds nothing.
    const other = project('versions-older');
    const later = new SharedLibrary(path.join(other.data, 'shared'));
    libraries.push(later);
    try {
      assert.equal(states(later.importByHand(two)), 'new ~1');
      assert.equal(states(later.importByHand(one)), 'older ~1');
      assert.equal(later.copies('s-1').length, 1);
    } finally { later.close(); fs.rmSync(other.root, { recursive: true, force: true }); }
  } finally {
    for (const library of libraries) try { library.close(); } catch { /* closed in the test */ }
    await cleanup(senderDaemon, receiver, sender);
  }
});

test('~N opens one copy, the header names the others, and sessions only a fetch brought leave the list', async () => {
  const sender = project('suffix');
  const senderDaemon = await startDaemon(sender.data, 0);
  const receiver = project('suffix-in');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    const say = (sessionId: string, text: string) => call(senderDaemon.connection, '/observe', { harness: 'claude-code', cwd: sender.root,
      observation: { observationId: randomUUID(), sessionId, type: 'input', data: { text } } });
    let n = 0;
    const exportNow = async (ids: string[]) => {
      const draft = await draftShare(senderDaemon.connection, ids);
      const out = path.join(sender.root, `${++n}.wisdom-share`);
      writeShare(draft, draft.findings, out);
      return out;
    };
    const c = daemon.connection;
    await say('s-copies', 'One.');
    await call(c, '/import', { file: await exportNow(['s-copies']) });
    await say('s-copies', 'Two.');
    await call(c, '/import', { file: await exportNow(['s-copies']) });

    // The plain ID opens the latest; the header says which copy it is and names the other.
    const latest = await glance(c, 's-copies');
    assert.match(latest, /^session s-copies .*\n(?:.*\n)*?copy ~2 · \d+ records · the latest, which the plain ID opens · also here: ~1 \(\d+ records, shared with you from .+\)$/m);
    assert.match(latest, /2 turns/);
    const older = await glance(c, 's-copies~1');
    assert.match(older, /^copy ~1 · \d+ records · not the latest: the plain ID opens ~2 · also here: ~2 /m);
    assert.match(older, /1 turn/);
    // Paging stays on the copy it started on.
    const page = (await call(c, '/ledger', { capture: 's-copies~1', open: 't1' })).text;
    assert.match(page, /^t1 · session s-copies /m);
    // A number the session does not have, or one on your own recording, is refused.
    await assert.rejects(glance(c, 's-copies~7'), /s-copies has no copy ~7 here\. Its copies: ~1, ~2\.$/);
    await call(c, '/observe', { harness: 'claude-code', cwd: receiver.root, observation: { observationId: randomUUID(), sessionId: 'mine-1', type: 'input', data: { text: 'Mine.' } } });
    await assert.rejects(glance(c, 'mine-1~1'), /mine-1 is recorded in this project, and reads show your own recording; ~1 names a teammate's copy, and none is here\./);
    // One session with one copy: no copy line.
    await say('s-single', 'Alone.');
    await call(c, '/import', { file: await exportNow(['s-single']) });
    assert.doesNotMatch(await glance(c, 's-single'), /^copy ~/m);

    // The list shows each session once. A session that only a team fetch brought is counted, not listed.
    let list = await glance(c);
    assert.match(list, /^shared with you · 2, read-only$/m);
    assert.equal(list.match(/^s-copies /gm)?.length, 1);
    const single = fs.readdirSync(path.join(receiver.data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory())
      .map(e => e.name).find(name => fs.existsSync(path.join(receiver.data, 'shared', name, 's-single')))!;
    fs.writeFileSync(path.join(receiver.data, 'team-imports.json'), JSON.stringify({ 'teammate/s-single': { commit: 'c', shareId: single } }));
    list = await glance(c);
    assert.match(list, /^shared with you · 1, read-only$/m);
    assert.doesNotMatch(list, /^s-single /m);
    assert.match(list, /^fetched for commits · 1 teammate's session, not listed: read them through their commits \(wisdom glance --commit <commit>, or wisdom view commits\), or glance one by its ID$/m);
    assert.match(await glance(c, 's-single'), /^session s-single /, 'still read by its ID');
    const { sessions } = await call(c, '/view', { view: 'shared' });
    assert.deepEqual(sessions.map((s: any) => [s.captureId, !!s.fetched]).sort(), [['s-copies', false], ['s-single', true]]);
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

test('wisdom import --remove takes out copies imported by hand, never a fetched one or your own', async () => {
  const sender = project('remove');
  const senderDaemon = await startDaemon(sender.data, 0);
  const receiver = project('remove-in');
  const daemon = await startDaemon(receiver.data, 0);
  try {
    const say = (sessionId: string, text: string) => call(senderDaemon.connection, '/observe', { harness: 'claude-code', cwd: sender.root,
      observation: { observationId: randomUUID(), sessionId, type: 'input', data: { text } } });
    let n = 0;
    const exportNow = async (ids: string[]) => {
      const draft = await draftShare(senderDaemon.connection, ids);
      const out = path.join(sender.root, `${++n}.wisdom-share`);
      writeShare(draft, draft.findings, out);
      return out;
    };
    const c = daemon.connection;
    const folders = () => fs.existsSync(path.join(receiver.data, 'shared'))
      ? fs.readdirSync(path.join(receiver.data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
    for (const text of ['One.', 'Two.', 'Three.']) {
      await say('s-r', text);
      const before = new Set(folders());
      await call(c, '/import', { file: await exportNow(['s-r']) });
      // The third copy stands for one a team fetch brought.
      if (text === 'Three.') fs.writeFileSync(path.join(receiver.data, 'team-imports.json'),
        JSON.stringify({ 'teammate/s-r': { commit: 'c', shareId: folders().find(name => !before.has(name)) } }));
    }
    const remove = (ref: string) => call(c, '/import', { remove: ref });

    await assert.rejects(remove('s-r~3'), /~3 of s-r stays: it came with wisdom team fetch for a commit, and goes when the team deletes the session or a newer version replaces it\./);
    assert.deepEqual(await remove('s-r~1'), { captureId: 's-r', removed: [1], stays: [2, 3] });
    assert.match(await glance(c, 's-r'), /^copy ~3 · /m);
    assert.deepEqual(await remove('s-r'), { captureId: 's-r', removed: [2], stays: [3] });
    await assert.rejects(remove('s-r'), /s-r has no copy imported by hand here\. ~3 stays: it came with wisdom team fetch/);
    assert.equal(folders().length, 1);
    // A removed copy's number is not given again.
    await say('s-r', 'Four.');
    const fourth = await call(c, '/import', { file: await exportNow(['s-r']) });
    assert.deepEqual(fourth.sessions.map((s: any) => s.copy), [4]);

    // A file of two sessions: removing one leaves the other readable.
    await say('m-a', 'A.');
    await say('m-b', 'B.');
    await call(c, '/import', { file: await exportNow(['m-a', 'm-b']) });
    assert.deepEqual(await remove('m-a'), { captureId: 'm-a', removed: [1], stays: [] });
    await assert.rejects(glance(c, 'm-a'), /No session/);
    assert.match(await glance(c, 'm-b'), /^session m-b /);

    // Your own recording is never this command's.
    await call(c, '/observe', { harness: 'claude-code', cwd: receiver.root, observation: { observationId: randomUUID(), sessionId: 'mine-r', type: 'input', data: { text: 'Mine.' } } });
    await assert.rejects(remove('mine-r'), /mine-r is recorded in this project, not imported: --remove takes out a teammate's copy, never your own recording\./);
    await assert.rejects(remove('nobody-x'), /No shared session matches "nobody-x"/);

    // The command says what it took out and what is still here.
    await say('s-r', 'Five.');
    await call(c, '/import', { file: await exportNow(['s-r']) });
    const out = await new Promise<string>(resolve => execFile(process.execPath, [bin, 'import', '--remove', 's-r~5'], { cwd: receiver.root }, (e, o, err) => resolve(e ? err : o)));
    assert.equal(out, 'Removed copy ~5 of s-r.\nStill here: ~3, ~4.\n');
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});
