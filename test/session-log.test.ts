import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { startDaemon, type Connection } from '../src/service/daemon.js';
import { call } from '../src/service/client.js';
import { draftFrom, writeShare, type Exported } from '../src/share/share.js';
import { cutSegment, joinSegments, joinUpTo, markAt, Redactor, sourceFromExport, startState, turnEnds, type JoinedSession, type LogState,
  type SessionSource } from '../src/session-log/index.js';
import type { LedgerRecord, Manifest } from '../src/core/schema.js';
import { openSession, observeSession } from './session.js';

const openai = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
const line = (entry: unknown) => JSON.stringify(entry) + '\n';

/** A recorded Claude Code session with its transcript, a subagent's transcript, a file change,
 * and a key in a tool's output and in a transcript line. `more` records a third turn. */
async function recorded() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wisdom-log-')));
  const dir = path.join(root, 'project'); fs.mkdirSync(dir);
  const transcript = path.join(root, 'main.jsonl'); fs.writeFileSync(transcript, '');
  const kid = path.join(root, 'kid.jsonl');
  const daemon = await startDaemon(path.join(dir, '.wisdom'), 0);
  const c = daemon.connection;
  const { captureId: id } = await openSession(c, { harness: 'claude-code', sessionId: 'log-session', workspaceRoot: dir, source: null });
  const send = (body: Record<string, unknown>) => observeSession(c, id, { observationId: randomUUID(), ...body });
  await send({ type: 'session_started', source: transcript, data: { sessionId: 'log-session', source: transcript } });

  await send({ type: 'input', data: { text: 'Write notes and look around.' } });
  fs.appendFileSync(transcript, line({ type: 'assistant', uuid: 'a1', timestamp: '2026-12-11T10:00:01.000Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Writing.' }] } }));
  await send({ type: 'tool_started', toolCallId: 'w', toolName: 'Write', data: { input: { file_path: path.join(dir, 'notes.md'), content: '# Notes\n' } } });
  fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\n');
  await send({ type: 'tool_finished', toolCallId: 'w', toolName: 'Write', isError: false, data: { response: { type: 'create' } } });
  await send({ type: 'tool_started', toolCallId: 'agent', toolName: 'Agent', data: { input: { description: 'look' } } });
  await send({ type: 'subagent_started', agentId: 'kid', data: { agentType: 'Explore' } });
  fs.writeFileSync(kid, line({ type: 'assistant', uuid: 'k1', message: { role: 'assistant', content: [{ type: 'text', text: 'Looked.' }] } }));
  await send({ type: 'subagent_stopped', agentId: 'kid', data: { agentType: 'Explore', transcriptPath: kid } });
  await send({ type: 'tool_finished', toolCallId: 'agent', toolName: 'Agent', isError: false, childAgentId: 'kid', data: { response: { content: 'Looked.' } } });
  await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Done.' } });

  await send({ type: 'input', data: { text: 'Show the key.' } });
  fs.appendFileSync(transcript, line({ type: 'assistant', uuid: 'a2', timestamp: '2026-12-11T10:00:02.000Z', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: `It is ${openai}.` }] } }));
  await send({ type: 'tool_started', toolCallId: 'b', toolName: 'Bash', data: { input: { command: 'cat .env' } } });
  await send({ type: 'tool_finished', toolCallId: 'b', toolName: 'Bash', isError: false, data: { response: { stdout: `OPENAI_KEY=${openai}` } } });
  await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Shown.' } });

  const more = async () => {
    await send({ type: 'input', data: { text: 'Change the notes.' } });
    fs.appendFileSync(transcript, line({ type: 'assistant', uuid: 'a3', timestamp: '2026-12-11T10:00:03.000Z', message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: 'Changing.' }] } }));
    await send({ type: 'tool_started', toolCallId: 'e', toolName: 'Edit', data: { input: { file_path: path.join(dir, 'notes.md') } } });
    fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\nmore\n');
    await send({ type: 'tool_finished', toolCallId: 'e', toolName: 'Edit', isError: false, data: { response: {} } });
    await send({ type: 'agent_settled', data: { lastAssistantMessage: 'Changed.' } });
  };
  const exported = async (): Promise<Exported> => call(c, '/view', { view: 'export', capture: id });
  return { root, daemon, c, id, more, exported };
}

/** A joined chain as a session folder, read the way `wisdom share` reads one. */
function asExported(joined: JoinedSession, dir: string): Exported {
  for (const file of joined.files) {
    fs.mkdirSync(path.dirname(path.join(dir, file.path)), { recursive: true });
    fs.writeFileSync(path.join(dir, file.path), file.bytes);
  }
  return { readVersion: joined.version!, manifest: joined.manifest, records: joined.records, dir, files: joined.files.map(f => f.path), nativeBytes: joined.nativeBytes };
}

/** A share file's lines, with the one thing that differs between two writes (its time) taken out. */
function shareLines(exported: Exported, out: string, redact = false): string[] {
  const draft = draftFrom([exported]);
  writeShare(draft, redact ? draft.findings : [], out);
  return zlib.gunzipSync(fs.readFileSync(out)).toString('utf8').split('\n').map(text => text.replace(/"createdAt":"[^"]*"/, '"createdAt":"<time>"'));
}

function cutAll(source: SessionSource, state: LogState, ends: number[]): { texts: string[]; states: LogState[] } {
  const texts: string[] = [], states: LogState[] = [];
  for (const end of ends) {
    const cut = cutSegment(source, state, end);
    if (!cut) continue;
    texts.push(cut.text); states.push(cut.state); state = cut.state;
  }
  return { texts, states };
}

test('a session cut into segments at every turn joins back to exactly the share file it gives today', async () => {
  const { root, daemon, more, exported } = await recorded();
  try {
    await more();
    const session = await exported();
    assert(session.nativeBytes > 0 && session.files.some(f => f.startsWith('subagents/')) && session.files.some(f => f.startsWith('payloads/')), 'the session has every kind of file');
    const source = sourceFromExport(session, 'recorder-1');
    const ends = turnEnds(session.records);
    assert.equal(ends.length, 3);
    const { texts } = cutAll(source, startState(source.session), ends);
    assert.equal(texts.length, 3);

    const joined = joinSegments(texts);
    assert.deepEqual(joined.session, { recorder: 'recorder-1', captureId: session.manifest.captureId });
    assert.equal(joined.turns, 3);
    assert.deepEqual(shareLines(asExported(joined, path.join(root, 'joined')), path.join(root, 'joined.share')),
      shareLines(session, path.join(root, 'today.share')));
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('cut while recording, a log grows by what was added and joins to the session as it is now', async () => {
  const { root, daemon, more, exported } = await recorded();
  try {
    const before = await exported();
    const first = cutSegment(sourceFromExport(before), startState({ captureId: before.manifest.captureId }))!;
    assert.equal(first.state.turns, 2);
    await more();
    const after = await exported();
    const second = cutSegment(sourceFromExport(after), first.state)!;
    assert.equal(second.segment.previous, first.hash);
    assert(second.segment.records.every(r => r.seq > first.state.seq), 'only what was added');
    assert.equal(second.segment.transcript!.offset, first.state.transcript);
    assert.deepEqual(second.segment.payloads.map(p => p.ref).filter(ref => first.state.payloads.has(ref)), [], 'no payload sent twice');
    assert.equal(cutSegment(sourceFromExport(after), second.state), undefined, 'nothing added, no segment');
    assert.deepEqual(shareLines(asExported(joinSegments([first.text, second.text]), path.join(root, 'joined')), path.join(root, 'joined.share')),
      shareLines(after, path.join(root, 'today.share')));
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('segments redacted one at a time join to the session redacted at once', async () => {
  const { root, daemon, more, exported } = await recorded();
  try {
    await more();
    const session = await exported();
    const source = sourceFromExport(session);
    const { texts } = cutAll(source, startState(source.session), turnEnds(session.records));
    const draft = draftFrom([session]);
    assert(draft.findings.some(f => f.value === openai));
    const redactor = new Redactor(new Map(draft.findings.map(f => [f.value, f.kind])));
    const redacted = texts.map(text => redactor.segment(JSON.parse(text)).text);
    assert(!redacted.some(text => text.includes(openai)), 'no segment holds the key');

    const joined = joinSegments(redacted);
    // The body (sessions, records, files); the header lists the redactions only when they are made.
    const body = (lines: string[]) => lines.slice(1);
    assert.deepEqual(body(shareLines(asExported(joined, path.join(root, 'joined')), path.join(root, 'joined.share'))),
      body(shareLines(session, path.join(root, 'today.share'), true)));
    // Every record still points at its own line in the redacted transcript.
    const text = joined.files.find(f => f.path === 'native-session.jsonl')!.bytes;
    for (const record of joined.records.filter(r => r.sourceOffset !== undefined)) {
      const own = text.subarray(record.sourceOffset!, record.sourceOffset! + record.sourceLength!).toString('utf8');
      assert(own.endsWith('\n') && JSON.parse(own), `record ${record.seq} points at a whole line`);
    }
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a chain is checked: one changed byte breaks it, and a marker gives that state and nothing after', async () => {
  const { root, daemon, more, exported } = await recorded();
  try {
    await more();
    const session = await exported();
    const source = sourceFromExport(session, 'recorder-1');
    const { texts, states } = cutAll(source, startState(source.session), turnEnds(session.records));

    const changed = [...texts];
    changed[1] = changed[1]!.replace('Show the key.', 'Show the kez.');
    assert.notEqual(changed[1], texts[1]);
    assert.throws(() => joinSegments(changed), /chain is broken/);
    assert.throws(() => joinSegments(texts.slice(1)), /first segment names a segment before it/);

    const t2 = markAt(states[1]!);
    assert.equal(t2.turn, 2);
    const upTo = joinUpTo(texts, t2);
    assert.deepEqual(upTo.records, session.records.filter(r => r.seq <= t2.seq));
    assert.equal(upTo.nativeBytes, t2.transcript);
    assert(upTo.nativeBytes < session.nativeBytes, 'the third turn\'s transcript is not in it');
    assert.throws(() => joinUpTo(texts, { ...t2, seq: t2.seq + 1 }), /not what its marker says/);
    assert.throws(() => joinUpTo(texts, { ...t2, session: { captureId: t2.session.captureId } }), /another session's log/);
  } finally { await daemon.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a subagent file that grows sends only its new bytes; one rewritten is sent whole', () => {
  const manifest = { schemaVersion: 1, captureId: 's' } as Manifest;
  const files = new Map<string, Buffer>([['subagents/a.jsonl', Buffer.from('one\n')], ['subagents/b.jsonl', Buffer.from('bee\n')]]);
  const records: LedgerRecord[] = [{ schemaVersion: 1, id: 'r1', captureId: 's', seq: 1, observedAt: '', type: 'input', summary: '' }];
  const source = (): SessionSource => ({ session: { captureId: 's' }, manifest, records, subagents: [...files.keys()], read: file => files.get(file) });
  const first = cutSegment(source(), startState({ captureId: 's' }))!;
  files.set('subagents/a.jsonl', Buffer.from('one\ntwo\n'));
  files.set('subagents/b.jsonl', Buffer.from('new\n'));
  const second = cutSegment(source(), first.state)!;
  assert.deepEqual(second.segment.records, []);
  assert.deepEqual(second.segment.subagents.pieces.map(p => [p.path, p.offset, p.content]), [['subagents/a.jsonl', 4, 'two\n'], ['subagents/b.jsonl', 0, 'new\n']]);
  const joined = joinSegments([first.text, second.text]);
  assert.deepEqual(joined.files.map(f => [f.path, f.bytes.toString()]), [['subagents/a.jsonl', 'one\ntwo\n'], ['subagents/b.jsonl', 'new\n']]);
});

test('turns end at the record before the next input; records before the first input go with it', () => {
  const r = (seq: number, type: string, agentId?: string) => ({ seq, type, ...(agentId ? { agentId } : {}) }) as LedgerRecord;
  assert.deepEqual(turnEnds([r(1, 'capture_started'), r(2, 'input'), r(3, 'tool_started'), r(4, 'input', 'kid'), r(5, 'input'), r(6, 'usage')]), [4, 6]);
  assert.deepEqual(turnEnds([r(1, 'input')]), [1]);
  assert.deepEqual(turnEnds([]), []);
});
