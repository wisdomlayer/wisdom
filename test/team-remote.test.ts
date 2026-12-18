/** The proof that team.ts stands on the port, not on git (policy 11.9, step 6): one team
 * scenario run twice, with the team's git remote and with a store that is not git (memory-remote.ts,
 * the planned server's shape), and the same outcome both times: a push, a teammate's fetch and
 * read, two guides for one commit settling, the PR check, prune, and a deletion. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { parse, stringify } from 'yaml';
import { startDaemon } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { prCheck, prune } from '../src/team/team.js';
import { recorderId, writePolicy } from '../src/team/gitrefs.js';
import { recordCommit } from '../src/team/githooks.js';
import { registerStore, SendFailed, teamRemote, type TeamRemote } from '../src/team/team-store/index.js';
import { gitRemote } from '../src/team/team-store/git-remote.js';
import { commitData } from '../src/commit-data/index.js';
import { MemoryTeam, memoryRemote } from './memory-remote.js';
import { observeSession, openSession } from './session.js';

const hasGit = spawnSync('git', ['--version'], { windowsHide: true }).status === 0;
const obs = (type: string, extra: Record<string, unknown> = {}) => ({ observationId: randomUUID(), type, ...extra });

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

async function until<T>(what: string, check: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  for (let waited = 0; waited < ms; waited += 100) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A guide that passed its check, as a teammate's own. */
const passing = (text: string) => ({ text, writtenAt: '2026-12-10T00:00:00Z', writer: 'a stand-in', problems: [], derived: true as const });

async function scenario(store: 'git' | 'memory') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wisdom-remote-${store}-`)));
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { windowsHide: true });
  const team = new MemoryTeam();
  // Both runs name one store, `proof`: the git adapter or the memory one, with a door to let a
  // teammate's version in just before a send, so the race in step 5 happens the same way on both.
  let before: (() => Promise<void>) | undefined;
  let refused = 0;
  registerStore('proof', (project, policy, name): TeamRemote => {
    const inner = store === 'git' ? gitRemote(project, name ?? 'origin', policy.repoId) : memoryRemote(team, project, name ?? 'memory');
    return { name: inner.name, index: () => inner.index(), bring: (i, items) => inner.bring(i, items), bringAll: (i, kinds) => inner.bringAll(i, kinds),
      async send(put, remove) {
        const first = before;
        if (first && put.some(item => item.kind === 'record')) { before = undefined; await first(); }
        try { return await inner.send(put, remove); } catch (error) { if (error instanceof SendFailed) refused++; throw error; }
      } };
  });
  const alice = person(root, 'alice', origin, false);
  fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\ntwo\n');
  const { file } = writePolicy(alice.dir);
  fs.writeFileSync(file, stringify({ ...parse(fs.readFileSync(file, 'utf8')), store: 'proof', retentionDays: 30 }));
  alice.git('add', '-A'); alice.git('commit', '-q', '-m', 'start'); alice.git('push', '-q', 'origin', 'main');
  const base = alice.git('rev-parse', 'HEAD');
  const daemon = await startDaemon(alice.data, 0);
  let bobDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    // Alice's agent makes a change, and she commits it.
    const { captureId: id } = await openSession(daemon.connection, { harness: 'pi', sessionId: 'alice-session-1', workspaceRoot: alice.dir, source: null });
    const send = (o: unknown) => observeSession(daemon.connection, id, o);
    await send(obs('input', { data: { text: 'Make two say TWO.' } }));
    await send(obs('tool_started', { toolCallId: 'e1', toolName: 'edit', data: { input: { path: 'a.ts' } } }));
    fs.writeFileSync(path.join(alice.dir, 'a.ts'), 'one\nTWO\n');
    await send(obs('tool_finished', { toolCallId: 'e1', toolName: 'edit', isError: false, data: { content: 'ok' } }));
    await until('the change', async () => /changed a\.ts/.test((await call(daemon.connection, '/ledger', { glance: true, capture: id })).text) ? true : undefined);
    alice.git('commit', '-q', '-am', 'two');
    const sha = alice.git('rev-parse', 'HEAD');
    alice.git('push', '-q', '--no-verify', 'origin', 'main');
    const kept = recordCommit(alice.data, sha);
    const me = recorderId(alice.data);
    const key = `${me}/alice-session-1`;

    // 1. The push: the session, then the record that names it.
    const pushed = await call(daemon.connection, '/team', { action: 'push' });
    // 1b. Pushing again sends nothing. Then a store without the session its record names (as one
    // just switched to is): the next push sends it again, though nothing changed here, and counts it.
    const again = await call(daemon.connection, '/team', { action: 'push' });
    await (await teamRemote(alice.dir, parse(fs.readFileSync(file, 'utf8')))).send([], [{ kind: 'session', id: key }]);
    const refilled = await call(daemon.connection, '/team', { action: 'push' });
    const sessionsOf = (result: { sessions: { state: string }[]; sessionsSent: number }) => ({ states: result.sessions.map(s => s.state), sent: result.sessionsSent });

    // 2. Bob clones the code and fetches the team's: Alice's session comes, read through the commit.
    const bob = person(root, 'bob', origin, true);
    bobDaemon = await startDaemon(bob.data, 0);
    const fetched = await call(bobDaemon.connection, '/team', { action: 'fetch' });
    const read = (await call(bobDaemon.connection, '/ledger', { glance: true, commit: sha })).text as string;

    // 3. The PR check, from Bob's clone.
    const check = await prCheck(bob.dir, `${base}..${sha}`);

    // 4. A second guide for the commit: Alice's pushed guide passed, so it is final, and Bob's
    // written afterwards gives way at his push (policy 6.12), whichever store holds them.
    const theirs = commitData(bob.dir).records;
    theirs.put(sha, JSON.stringify({ ...kept, guide: passing('Bob\'s guide.') }, null, 2) + '\n', 'bob', theirs.version('own', sha));
    const bobPushed = await call(bobDaemon.connection, '/team', { action: 'push' });
    const settled = JSON.parse(theirs.read('own', sha)!.toString('utf8')).guide.text === kept.guide!.text;

    // 5. Someone pushed first: Alice's next commit has a record, and Bob's copy of it reaches the
    // team between Alice reading what the team holds and her send. Her send is refused; she
    // settles with Bob's (neither has a passing guide, and neither builds on the other: the
    // team's stands), and the record counts as sent.
    fs.writeFileSync(path.join(alice.dir, 'b.ts'), 'b\n');
    alice.git('add', 'b.ts'); alice.git('commit', '-q', '-m', 'three');
    const sha2 = alice.git('rev-parse', 'HEAD');
    alice.git('push', '-q', '--no-verify', 'origin', 'main');
    const kept2 = recordCommit(alice.data, sha2);
    const bobs = commitData(bob.dir).records;
    const bobVersion = bobs.write(JSON.stringify({ ...kept2, guide: undefined, madeAt: '2026-12-10T00:00:00Z', recorder: 'bob' }, null, 2) + '\n', 'bob\'s record');
    before = async () => (await teamRemote(bob.dir, parse(fs.readFileSync(file, 'utf8')))).send([{ kind: 'record', id: sha2, version: bobVersion }]);
    const raced = await call(daemon.connection, '/team', { action: 'push' });
    const race2 = { records: raced.records, refused, standing: commitData(alice.dir).records.version('own', sha2) === bobVersion };

    // 6. Prune keeps what a record still names; a deletion goes to every clone.
    const pruned = await prune(daemon.captures, undefined, Date.now() + 90 * 86_400_000);
    const deleted = await call(daemon.connection, '/team', { action: 'delete', session: 'alice-session-1' });
    const afterDelete = await call(bobDaemon.connection, '/team', { action: 'fetch' });

    const name = (text: string) => text.replaceAll(sha, '<sha>').replaceAll(sha.slice(0, 12), '<sha>').replaceAll(base.slice(0, 12), '<base>').replaceAll(me, '<me>');
    return {
      outcome: {
        pushed: { records: pushed.records, sessions: pushed.sessions.map((s: { state: string }) => s.state), missing: pushed.missing, links: pushed.links },
        again: sessionsOf(again), refilled: sessionsOf(refilled), pushedSent: pushed.sessionsSent,
        fetched: { imported: fetched.imported.map(name), records: fetched.records },
        read: { names: read.includes('alice-se'), says: /not recorded/.test(read) },
        check: { ok: check.ok, text: name(check.text) },
        race: { records: bobPushed.records, lost: bobPushed.lost.map(name), finalKept: settled }, race2,
        pruned, deleted: name(deleted.key), removed: afterDelete.removed.map(name),
      },
      gitRefsOnRemote: execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/wisdom/'], { cwd: origin, encoding: 'utf8' }).trim().split('\n').filter(Boolean).length,
      memorySends: team.sends, key,
    };
  } finally {
    await bobDaemon?.close();
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the same team, on the git remote and on a store that is not git: the same outcome', { skip: !hasGit }, async () => {
  const git = await scenario('git');
  const memory = await scenario('memory');
  // What happened, in the git run.
  const o = git.outcome;
  assert.equal(o.pushed.records, 1);
  assert.deepEqual(o.pushed.sessions, ['new version']);
  assert.equal(o.pushedSent, 1);
  assert.deepEqual(o.again, { states: [], sent: 0 });
  assert.deepEqual(o.refilled, { states: ['sent, unchanged here'], sent: 1 });
  assert.deepEqual(o.pushed.missing, []);
  assert.deepEqual(o.fetched.imported, ['<me>/alice-session-1']);
  assert.deepEqual(o.read, { names: true, says: false });
  assert.equal(o.check.ok, true, o.check.text);
  assert.match(o.check.text, /^<sha> {2}two$/m);
  assert.deepEqual(o.race, { records: 0, lost: ['<sha>'], finalKept: true });
  assert.deepEqual(o.race2, { records: 1, refused: 1, standing: true });
  assert.deepEqual(o.pruned, []);
  assert.equal(o.deleted, '<me>/alice-session-1');
  assert.deepEqual(o.removed, ['<me>/alice-session-1']);
  // The same with the other store, which never touched the remote's refs.
  assert.deepEqual(memory.outcome, git.outcome);
  assert.ok(git.gitRefsOnRemote > 0);
  assert.equal(memory.gitRefsOnRemote, 0);
  assert.ok(memory.memorySends > 0);
});
