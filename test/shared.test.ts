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
import { SharedLibrary, shareKey } from '../src/share/shared.js';
import { forRecord } from '../src/storage/store.js';
import { planClone } from '../src/sessions/clone.js';
import { storeEvidence } from '../src/visualizer/evidence.js';
import { renderRecord } from '../src/read/discovery.js';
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
    const share = imported.sessions[0].share;
    assert.match(share, /^[a-f0-9]{8}$/);

    const list = await glance(c);
    assert.match(list, /^shared with you · 1 share, read-only, each named by its share ID$/m);
    assert.match(list, new RegExp(`^${share}  claude-code  .+  1 turn  session sent-session  from ${path.basename(sender.root)}, shared `, 'm'));

    // Opened by its share ID, or by its session ID while it is the one share of that session.
    for (const name of [share, 'sent-session']) {
      const header = await glance(c, name);
      assert.match(header, new RegExp(`^shared copy from ${path.basename(sender.root)}, shared .+ · read-only, as recorded on the sender's machine$`, 'm'));
      assert.match(header, new RegExp(`^share ${share} · session sent-session · yours: clone or hand off from it; remove it with wisdom import --remove ${share}$`, 'm'));
    }
    const header = await glance(c, 'sent-session');
    assert.match(header, /^redacted by sender ×1$/m);
    assert.doesNotMatch(header, /resume with/);
    const turn = (await call(c, '/ledger', { capture: 'sent-session', open: 't1' })).text;
    assert.match(turn, /\[redacted by sender: openai-key\]/);
    assert(!turn.includes(secret));

    const { sessions } = await call(c, '/view', { view: 'shared' });
    assert.equal(sessions[0].shared.project, path.basename(sender.root));
    assert.deepEqual([sessions[0].captureId, sessions[0].sessionId], [share, 'sent-session'], 'Usage lists a share by its share ID');
    assert.equal(sessions[0].resume, undefined, 'a shared session has no resume command');
    const events = await call(c, '/view', { view: 'capture', captureId: 'sent-session' });
    assert(events.events.some((e: any) => e.type === 'tool_finished' && e.isError));

    const again = await call(c, '/import', { file });
    assert.equal(again.added, false, 'the same file imported twice is one share');
    assert.equal(again.sessions[0].share, share);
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
    const out = await run();
    const share = /^ {2}([a-f0-9]{8}) /m.exec(out)?.[1] ?? '';
    assert.equal(out, [
      `Shared with you from ${path.basename(sender.root)}, shared ${/shared (\S+ \S+Z)/.exec(await glance(daemon.connection, 'sent-session'))?.[1] ?? ''}, 1 share, each named by its share ID:`,
      `  ${share}  claude-code  1 turn, session sent-session`,
      'The sender redacted 1 value.',
      `Read-only, as recorded on the sender's machine. Read it with: wisdom glance ${share} · remove it with: wisdom import --remove ${share}`,
      '',
    ].join('\n'));
    assert.match(await run(), new RegExp(`^Nothing new from .+:\\n {2}${share} {2}claude-code {2}already here: this file was imported before, session sent-session\\n`));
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
    assert.match(await glance(daemon.connection), /^shared with you · 1 share, read-only/m);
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
    const { sessions: [{ share }] } = await call(daemon.connection, '/import', { file });
    // The daemon runs in this process, so the CLI must not block its event loop.
    const stderr = await new Promise<string>(resolve => execFile(process.execPath, [bin, 'handoff', 'sent-session'], { cwd: receiver.root }, (_e, _o, err) => resolve(err)));
    assert.match(stderr, new RegExp(`^A shared session is read-only, so it cannot be resumed\\. Start a new one that reads it: wisdom handoff claude\\|codex\\|pi --source ${share}`));
  } finally { await cleanup(daemon, senderDaemon, receiver, sender); }
});

/** A sender's project, the sessions it records, and its exports. */
async function sending(name: string) {
  const place = project(name);
  const daemon = await startDaemon(place.data, 0);
  let n = 0;
  return {
    place, daemon,
    say: (sessionId: string, text: string) => call(daemon.connection, '/observe', { harness: 'claude-code', cwd: place.root,
      observation: { observationId: randomUUID(), sessionId, type: 'input', data: { text } } }),
    exportNow: async (ids: string[]) => {
      const draft = await draftShare(daemon.connection, ids);
      const out = path.join(place.root, `${++n}.wisdom-share`);
      writeShare(draft, draft.findings, out);
      return out;
    },
  };
}
const folders = (data: string) => fs.existsSync(path.join(data, 'shared'))
  ? fs.readdirSync(path.join(data, 'shared'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort() : [];
/** Mark folders as a team fetch's, as `team-imports.json` does: recorder/session → folder. */
const markFetched = (data: string, entries: Record<string, string>) => fs.writeFileSync(path.join(data, 'team-imports.json'),
  JSON.stringify(Object.fromEntries(Object.entries(entries).map(([key, shareId]) => [key, { commit: 'c', shareId }]))));
/** Import as a team fetch does, into the library the daemon opens next. */
function fetchInto(data: string, file: string): string {
  const library = new SharedLibrary(path.join(data, 'shared'));
  try { return library.import(file).store.shared.shareId; } finally { library.close(); }
}

test('every import by hand is a share of its own: one session twice is two shares, one file twice is one (issue 49)', async () => {
  const from = await sending('shares');
  const receiver = project('shares-in');
  let daemon = await startDaemon(receiver.data, 0);
  try {
    await from.say('s-1', 'One.');
    const one = await from.exportNow(['s-1']);
    await from.say('s-1', 'Two.');
    const two = await from.exportNow(['s-1']);
    let c = daemon.connection;
    const shareOf = async (file: string) => (await call(c, '/import', { file })).sessions[0];
    const first = await shareOf(one);
    assert.equal(first.state, 'new');
    const again = await shareOf(one);
    assert.deepEqual([again.state, again.share], ['here', first.share], 'the same file read twice is the same share');
    const renamed = path.join(from.place.root, 'renamed.wisdom-share');
    fs.copyFileSync(one, renamed);
    assert.equal((await shareOf(renamed)).share, first.share, 'its name does not matter, its bytes do');
    const second = await shareOf(two);
    assert.equal(second.state, 'new');
    assert.notEqual(second.share, first.share);

    // Both are listed, each by its share ID, with the session it holds.
    const list = await glance(c);
    assert.match(list, /^shared with you · 2 shares, read-only, each named by its share ID$/m);
    for (const share of [first.share, second.share]) assert.match(list, new RegExp(`^${share}  claude-code  .*  session s-1  from `, 'm'));
    assert.match(await glance(c, first.share), /1 turn/);
    assert.match(await glance(c, second.share), /2 turns/);
    // Paging stays on the share it started on.
    assert.match((await call(c, '/ledger', { capture: first.share, open: 't1' })).text, /^t1 · session s-1 /m);
    // The session ID fits both: listed, never guessed.
    await assert.rejects(glance(c, 's-1'), (error: Error) => {
      assert.match(error.message, /^"s-1" fits 2 shares of it; name one:$/m);
      for (const share of [first.share, second.share]) assert.match(error.message, new RegExp(`^ {2}${share} {2}share of session s-1$`, 'm'));
      return true;
    });

    // A team fetch brings the same file. The fetched copy is the team's, out of the list; the shares stay listed.
    await daemon.close();
    const fetched = fetchInto(receiver.data, two);
    markFetched(receiver.data, { 'teammate/s-1': fetched });
    daemon = await startDaemon(receiver.data, 0);
    c = daemon.connection;
    assert.equal(folders(receiver.data).length, 3, 'two shares and the fetched copy, never one folder for two');
    const after = await glance(c);
    assert.match(after, /^shared with you · 2 shares, /m);
    assert.match(after, /^fetched for commits · 1 teammate's session, not listed/m);
    assert.match(await glance(c, 's-1'), /^fetched for a commit · the team's copy of recorder teammate's session, read-only/m, 'the session ID opens the fetched copy');
    // Issue 49: importing by hand what a fetch brought makes a share, listed.
    await from.say('s-1', 'Three.');
    const third = await shareOf(await from.exportNow(['s-1']));
    assert.equal(third.state, 'new');
    assert.match(await glance(c), /^shared with you · 3 shares, /m);
  } finally { await cleanup(daemon, from.daemon, receiver, from.place); }
});

test('a teammate\'s session is known by recorder and session ID: names, evidence, clone and handoff', async () => {
  // Two machines recorded sessions under one ID (a transcript copied and resumed).
  const a = await sending('recorder-a');
  const b = await sending('recorder-b');
  const receiver = project('recorders-in');
  const me = randomUUID();
  fs.writeFileSync(path.join(receiver.data, 'recorder.json'), JSON.stringify({ id: me }));
  await a.say('01a25045-same', 'A asks.');
  await b.say('01a25045-same', 'B asks.');
  await b.say('01a25045-same', 'B asks again.');
  const folderA = fetchInto(receiver.data, await a.exportNow(['01a25045-same']));
  const folderB = fetchInto(receiver.data, await b.exportNow(['01a25045-same']));
  markFetched(receiver.data, { 'rec-a/01a25045-same': folderA, 'rec-b/01a25045-same': folderB });
  const daemon = await startDaemon(receiver.data, 0);
  const library = new SharedLibrary(path.join(receiver.data, 'shared'));
  try {
    const c = daemon.connection;
    await call(c, '/observe', { harness: 'claude-code', cwd: receiver.root, observation: { observationId: randomUUID(), sessionId: '01a25045-mine', type: 'input', data: { text: 'Mine.' } } });

    // A short form that fits two IDs lists them with where each came from.
    await assert.rejects(glance(c, '01a25045'), (error: Error) => {
      assert.equal(error.message.split('\n')[0], '"01a25045" matches 2 sessions; give more of the ID:');
      assert.match(error.message, /^ {2}01a25045-mine {2}claude-code {2}\S+ \S+Z {2}yours$/m);
      assert.match(error.message, /^ {2}01a25045-same {2}claude-code {2}\S+ \S+Z {2}fetched for a commit$/m);
      return true;
    });
    // One ID, two recorders: listed by recorder/ID, never guessed, never merged.
    await assert.rejects(glance(c, '01a25045-same'), /"01a25045-same" fits 2 fetched sessions, recorded on different machines; name one:\n {2}rec-a\/01a25045-same {2}fetched for a commit\n {2}rec-b\/01a25045-same {2}fetched for a commit/);
    assert.match(await glance(c, 'rec-a/01a25045-same'), /1 turn/);
    assert.match(await glance(c, 'rec-b/01a25045-same'), /2 turns/);
    assert.match(await glance(c, `${me}/01a25045-mine`), /^session 01a25045-mine /m, 'your own recorder names your own session');
    assert.match(await glance(c), /^fetched for commits · 2 teammates' sessions, not listed/m);
    // Copy numbers are gone, with no alias.
    await assert.rejects(glance(c, '01a25045-same~1'), /"01a25045-same~1": copy numbers are gone since Wisdom 0.8.1\. A session shared with you is named by its share ID: wisdom glance lists them\./);

    // Commit evidence: each session as its record names it, by recorder.
    const lookup = library.lookup(daemon.captures);
    const storeOf = (folder: string) => library.all.find(store => store.shared.shareId === folder);
    assert.equal(lookup('01a25045-same', 'rec-a'), storeOf(folderA));
    assert.equal(lookup('01a25045-same', 'rec-b'), storeOf(folderB));
    assert.equal(lookup('01a25045-same'), undefined, 'a record with no recorder: two sessions have that ID, so none is picked');
    assert.equal(lookup('01a25045-mine', me), daemon.captures);
    assert.equal(lookup('01a25045-mine', 'rec-a'), undefined, 'another recorder\'s session is never your own under the same ID');
    assert.equal(lookup('01a25045-mine'), daemon.captures, 'a record with no recorder: the one session here with that ID');
    assert.equal(forRecord(lookup, { recorder: 'rec-b', sessions: [{ id: '01a25045-same' }] })('01a25045-same'), storeOf(folderB));
    // A commit read names each step's session so that it opens that one (live test 1.12): recorder/ID
    // where the ID alone would open another, the plain ID where it opens this one.
    const recordOf = (id: string, recorder: string): any => ({ kind: 'wisdom-commit-record', version: 1, recorder, made: 'commit', madeAt: '2026-12-09T00:00:00Z', wisdomVersion: 'test',
      commit: { sha: 'a'.repeat(40), subject: 'x', committedAt: '2026-12-09T00:00:00Z', tree: '' },
      steps: [{ session: id, position: 't1', before: null, after: null, attribution: 'observed-during-tool' }],
      files: [{ path: 'a.ts', operation: 'modify', added: 1, removed: 0, complete: true, chain: [0], pieces: [{ header: '@@ -1,0 +1,1 @@', steps: [0], unexplained: 0 }] }],
      sessions: [{ id, harness: 'claude-code', recorder, positions: ['t1'] }] });
    assert.match(renderRecord(recordOf('01a25045-same', 'rec-b'), 1, lookup).join('\n'), /"capture":"rec-b\/01a25045-same"/);
    assert.match(renderRecord(recordOf('01a25045-mine', me), 1, lookup).join('\n'), /"capture":"01a25045"/);
    // Your own session, when a teammate's session here has its ID too: its plain ID opens yours, so it is named so.
    const own = recordOf('01a25045-same', me);
    await call(c, '/observe', { harness: 'claude-code', cwd: receiver.root, observation: { observationId: randomUUID(), sessionId: '01a25045-same', type: 'input', data: { text: 'Mine too.' } } });
    assert.match(renderRecord(own, 1, library.lookup(daemon.captures), undefined, false, { recorder: me }).join('\n'), /"capture":"01a25045"/);
    assert.match(renderRecord(recordOf('01a25045-same', 'rec-a'), 1, library.lookup(daemon.captures), undefined, false, { recorder: me }).join('\n'), /"capture":"rec-a\/01a25045-same"/);
    // Commits reads them the same way: each session by its recorder, never the other's under the same ID.
    const evidence = storeEvidence(lookup, () => ['01a25045-same', '01a25045-mine']);
    assert.deepEqual([evidence.session('01a25045-same', 'rec-a')?.turns, evidence.session('01a25045-same', 'rec-b')?.turns, evidence.session('01a25045-same')], [1, 2, undefined]);
    assert.deepEqual(evidence.turns!('01a25045-same', 'rec-b').map(t => t.request), ['B asks.', 'B asks again.']);
    // A share is never a commit's evidence.
    await a.say('only-shared', 'Shared by hand.');
    const { sessions: [shared] } = await call(c, '/import', { file: await a.exportNow(['only-shared']) });
    assert.equal(library.lookup(daemon.captures)('only-shared'), undefined);
    assert.match(await glance(c, shared.share), /^session only-shared /m);

    // The team's copy is never cloned or handed off from.
    assert.deepEqual(await call(c, '/resolve', { name: 'rec-a/01a25045-same' }), { captureId: 'rec-a/01a25045-same', sessionId: '01a25045-same', kind: 'fetched' });
    await assert.rejects(planClone(c, receiver.data, 'rec-a/01a25045-same', receiver.root), /^Error: rec-a\/01a25045-same is the team's copy, fetched for a commit: it is read through its commit \(wisdom glance rec-a\/01a25045-same\), never cloned\./);
    const stderr = await new Promise<string>(resolve => execFile(process.execPath, [bin, 'handoff', 'claude', '--source', 'rec-b/01a25045-same', 'go on'], { cwd: receiver.root }, (_e, _o, err) => resolve(err)));
    assert.match(stderr, /rec-b\/01a25045-same is the team's copy, fetched for a commit: .* never handed off from\./);
  } finally { library.close(); await cleanup(daemon, a.daemon, b.daemon, receiver, a.place, b.place); }
});

test('wisdom import --remove takes out one share, never a fetched session or your own', async () => {
  const from = await sending('remove');
  const receiver = project('remove-in');
  let daemon = await startDaemon(receiver.data, 0);
  try {
    let c = daemon.connection;
    const shareOf = async (file: string) => (await call(c, '/import', { file })).sessions.map((s: any) => s.share);
    await from.say('s-r', 'One.');
    const [first] = await shareOf(await from.exportNow(['s-r']));
    await from.say('s-r', 'Two.');
    const twoFile = await from.exportNow(['s-r']);
    const [second] = await shareOf(twoFile);
    const remove = (ref: string) => call(c, '/import', { remove: ref });

    await assert.rejects(remove('s-r'), /"s-r" fits 2 shares of it; name one:/);
    assert.deepEqual(await remove(first), { share: first, captureId: 's-r' });
    assert.match(await glance(c, 's-r'), /2 turns/, 'the session ID now opens the one share left');
    assert.deepEqual(await remove('s-r'), { share: second, captureId: 's-r' });
    assert.deepEqual(folders(receiver.data), []);

    // A fetched session is not this command's.
    await daemon.close();
    markFetched(receiver.data, { 'teammate/s-r': fetchInto(receiver.data, twoFile) });
    daemon = await startDaemon(receiver.data, 0);
    c = daemon.connection;
    await assert.rejects(remove('s-r'), /s-r stays: it came with wisdom team fetch for a commit, and goes when the team deletes the session, a newer version replaces it, or you clean up that work here: wisdom team clean/);
    // With the fetched copy here, a session ID still names its shares (live test 1.7).
    const [kept1] = await shareOf(await from.exportNow(['s-r']));
    const [kept2] = await shareOf(await from.exportNow(['s-r']));
    await assert.rejects(remove('s-r'), /"s-r" fits 2 shares of it; name one:/);
    assert.deepEqual(await remove(kept1), { share: kept1, captureId: 's-r' });
    assert.deepEqual(await remove('s-r'), { share: kept2, captureId: 's-r' });
    await assert.rejects(remove('s-r'), /s-r stays: it came with wisdom team fetch/);

    // A file of two sessions: removing one share leaves the other.
    await from.say('m-a', 'A.');
    await from.say('m-b', 'B.');
    const [shareA, shareB] = await shareOf(await from.exportNow(['m-a', 'm-b']));
    assert.deepEqual(await remove(shareA), { share: shareA, captureId: 'm-a' });
    await assert.rejects(glance(c, 'm-a'), /No session/);
    assert.match(await glance(c, shareB), /^session m-b /m);

    // Your own recording is never this command's.
    await call(c, '/observe', { harness: 'claude-code', cwd: receiver.root, observation: { observationId: randomUUID(), sessionId: 'mine-r', type: 'input', data: { text: 'Mine.' } } });
    await assert.rejects(remove('mine-r'), /mine-r is recorded in this project, not imported: --remove takes out a share, never your own recording\./);
    await assert.rejects(remove('nobody-x'), /No share matches "nobody-x"/);

    // The command says what it took out.
    await from.say('s-r', 'Three.');
    const [third] = await shareOf(await from.exportNow(['s-r']));
    const out = await new Promise<string>(resolve => execFile(process.execPath, [bin, 'import', '--remove', third], { cwd: receiver.root }, (e, o, err) => resolve(e ? err : o)));
    assert.equal(out, `Removed share ${third} of session s-r.\n`);
  } finally { await cleanup(daemon, from.daemon, receiver, from.place); }
});

test('data from 0.8.0 keeps every copy, each imported by hand now a share, and forgets the copy numbers', async () => {
  const from = await sending('upgrade');
  const receiver = project('upgrade-in');
  const dir = path.join(receiver.data, 'shared');
  try {
    await from.say('s-u', 'One.');
    // 0.8.0 named a copy imported by hand by its file's hash, as a fetch does, and numbered it.
    const folder = fetchInto(receiver.data, await from.exportNow(['s-u']));
    fs.writeFileSync(path.join(dir, 'copies.json'), JSON.stringify({ 's-u': { last: 1, copies: { [folder]: { n: 1, hash: 'x' } } } }));
    const library = new SharedLibrary(dir);
    try {
      assert(!fs.existsSync(path.join(dir, 'copies.json')));
      assert.deepEqual(library.sessions().map(s => [s.name, s.captureId, !!s.fetched]), [[shareKey(folder, 's-u'), 's-u', false]]);
    } finally { library.close(); }
  } finally { await cleanup(from.daemon, receiver, from.place); }
});
