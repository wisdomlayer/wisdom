/** The rules on their own (policy 11.6, 11.7): the record merge, the team check of one record,
 * and the session model with its links, on plain objects. No git, no store, no daemon. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { settleFinal, settleRecord, type Stored } from '../src/commit-rules/records.js';
import { checkRecord } from '../src/commit-rules/check.js';
import { sessionItems, type AssembledTurn } from '../src/session-model/session.js';
import { sessionLinks } from '../src/session-model/links.js';
import { memoryData } from './memory-repos.js';
import { PLAIN_WRITER } from '../src/team/writer.js';
import type { CommitRecord, RecordGuide } from '../src/team/commits.js';

const guide = (text: string, problems: string[] = [], writer = 'claude-haiku-5-5'): RecordGuide =>
  ({ text, writtenAt: '2026-12-10T00:00:00Z', writer, problems, derived: true });
const record = (extra: Partial<CommitRecord> = {}): CommitRecord => ({
  kind: 'wisdom-commit-record', version: 1, made: 'commit', madeAt: '2026-12-10T00:00:00Z', wisdomVersion: '0.9.0',
  commit: { sha: 'a'.repeat(40), subject: 'work', committedAt: '2026-12-10T00:00:00Z', tree: 'b'.repeat(40) },
  steps: [], files: [], sessions: [], ...extra });
const agentRecord = (extra: Partial<CommitRecord> = {}) => record({
  steps: [{ session: 's1', position: 't1/c1', attribution: 'observed-during-tool', before: null, after: 'h1' }],
  sessions: [{ id: 's1-session-id', harness: 'claude-code', recorder: 'r1', positions: ['t1/c1'] }], ...extra });

/** A stored version, counting its reads. */
const reads: string[] = [];
const stored = (version: string, value?: CommitRecord, bytes = JSON.stringify(value ?? version)): Stored =>
  ({ version, record: () => { reads.push(version); return value; }, bytes: () => Buffer.from(bytes) });
/** History as pairs: [older, newer]. */
const history = (...pairs: [string, string][]) => (older: string, newer: string) => pairs.some(([a, b]) => a === older && b === newer);
const none = history();

test('settleRecord: the same version is kept, unread', () => {
  reads.length = 0;
  assert.deepEqual(settleRecord(stored('v1', record()), stored('v1', record()), none), { do: 'keep' });
  assert.deepEqual(reads, []);
});

test('settleRecord: no record here takes the team\'s, nothing lost', () => {
  assert.deepEqual(settleRecord(undefined, stored('v2', record()), none), { do: 'take', guideLost: false });
});

test('settleRecord: the team\'s final guide wins; a different guide written here is lost', () => {
  const ours = stored('v1', record({ guide: guide('mine') })), theirs = stored('v2', record({ guide: guide('final') }));
  assert.deepEqual(settleRecord(ours, theirs, none), { do: 'take', guideLost: true });
  // The same text is not lost; nor is a guide the team's builds on.
  assert.deepEqual(settleRecord(stored('v1', record({ guide: guide('final') })), theirs, none), { do: 'take', guideLost: false });
  assert.deepEqual(settleRecord(ours, theirs, history(['v1', 'v2'])), { do: 'take', guideLost: false });
});

test('settleRecord: the team\'s builds on this one: take it', () => {
  assert.deepEqual(settleRecord(stored('v1', record()), stored('v2', record()), history(['v1', 'v2'])), { do: 'take', guideLost: false });
});

test('settleRecord: this one builds on the team\'s: keep it for the next push', () => {
  assert.deepEqual(settleRecord(stored('v2', record()), stored('v1', record()), history(['v1', 'v2'])), { do: 'keep' });
});

test('settleRecord: both changed: this one\'s passing guide goes on top of the team\'s record', () => {
  const theirs = record({ guideMissing: 'no writer', files: [{ path: 'x', operation: 'modify', added: 1, removed: 0, complete: true, chain: [] }] });
  const settled = settleRecord(stored('v1', record({ guide: guide('mine') })), stored('v2', theirs), none);
  assert.equal(settled.do, 'mergeGuide');
  if (settled.do !== 'mergeGuide') return;
  assert.equal(settled.record.guide?.text, 'mine');
  assert.equal(settled.record.files[0].path, 'x');
  assert.equal('guideMissing' in settled.record, false);
});

test('settleRecord: both changed, no passing guide here: take the team\'s', () => {
  assert.deepEqual(settleRecord(stored('v1', record({ guide: guide('mine', ['bad']) })), stored('v2', record()), none), { do: 'take', guideLost: true });
  assert.deepEqual(settleRecord(stored('v1', record()), stored('v2', record()), none), { do: 'take', guideLost: false });
});

test('settleFinal: a final guide changed on the team is put back; a new final guide is kept', () => {
  const seen = stored('v1', record({ guide: guide('final') }), 'first'), changed = stored('v2', record({ guide: guide('other') }), 'second');
  assert.deepEqual(settleFinal(seen, changed, 'v1'), { restore: true, final: false, stands: seen });
  assert.deepEqual(settleFinal(seen, changed, undefined), { restore: true, final: true, stands: seen });
  // The same bytes under a new version, or a seen copy with no passing guide: the team's stands.
  const same = stored('v3', record({ guide: guide('final') }), 'first');
  assert.equal(settleFinal(seen, same, 'v1').stands, same);
  assert.equal(settleFinal(stored('v0', record()), changed, undefined).restore, false);
  // No passing guide: nothing final.
  assert.deepEqual(settleFinal(undefined, stored('v4', record()), undefined).final, false);
});

const context = { remote: 'origin', requireGuides: true, sessionOnRemote: (recorder: string, id: string) => recorder === 'r1' && id !== 'gone' };

test('checkRecord: agent work with a passing guide', () => {
  const sha = 'a'.repeat(40);
  assert.deepEqual(checkRecord(agentRecord({ guide: guide('why') }), sha, context),
    { problems: [], guide: 'model', line: '    agent work · guide by claude-haiku-5-5 · 1 sessions' });
  assert.equal(checkRecord(agentRecord({ guide: guide('why', [], PLAIN_WRITER) }), sha, context).guide, 'plain');
});

test('checkRecord: what needs attention, named for the commit it came from', () => {
  const missing = agentRecord({ guideMissing: 'writer timed out', sessions: [{ id: 'gone', harness: 'pi', recorder: 'r1', positions: [] }] });
  const found = checkRecord(missing, 'c'.repeat(40), context);
  assert.deepEqual(found.problems, [`agent work without a guide (writer timed out), in ${'a'.repeat(12)}, which it came from`, 'session gone is not on origin']);
  assert.equal(found.guide, undefined);
  assert.equal(found.line, `    ${found.problems.join(' · ')}`);
  // Guides not required: only the session.
  assert.deepEqual(checkRecord(missing, 'a'.repeat(40), { ...context, requireGuides: false }).problems, ['session gone is not on origin']);
});

test('checkRecord: no agent work needs no guide', () => {
  assert.deepEqual(checkRecord(record(), 'a'.repeat(40), context), { problems: [], line: '    no agent work recorded · 0 sessions' });
});

const turn: AssembledTurn = {
  captureId: 's1',
  request: { id: 'r1', at: '2026-12-10T00:00:00Z', text: { text: 'fix it' } },
  items: [
    { kind: 'thinking', id: 'm1:0', at: '2026-12-10T00:00:01Z', text: { text: 'hmm' } },
    { kind: 'text', id: 'm1:1', at: '2026-12-10T00:00:01Z', text: { text: 'on it' }, source: 'transcript' },
    { kind: 'tool', id: 'm1:2', at: '2026-12-10T00:00:02Z', toolCallId: 'call1', name: 'Edit', status: 'ok', native: true,
      changes: [{ kind: 'change', id: 'f1', at: '2026-12-10T00:00:03Z', path: 'a.ts', attribution: 'observed-during-tool' }] },
    { kind: 'tool', id: 'h2', at: '2026-12-10T00:00:04Z', toolCallId: 'call2', name: 'Task', status: 'ok', changes: [],
      subagent: { agentId: 'sub1', items: [
        { kind: 'tool', id: 'h3', at: '2026-12-10T00:00:05Z', toolCallId: 'call3', name: 'Write', agentId: 'sub1', status: 'ok',
          changes: [{ kind: 'change', id: 'f2', at: '2026-12-10T00:00:06Z', path: 'b.ts', attribution: 'observed-during-tool' }] }] } },
    { kind: 'change', id: 'f3', at: '2026-12-10T00:00:07Z', path: 'c.ts', attribution: 'external-or-unknown' },
  ],
  tokens: { calls: 1, input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0, total: 15, costUsd: null },
};
const facts = (id: string) => ({ m1: { linkBasis: 'recorded-turn' as const }, f1: { beforeHash: 'h0', afterHash: 'h1' }, f3: { beforeHash: null, afterHash: 'h9' } } as Record<string, any>)[id];

test('sessionItems: the assembled turn as fixed kinds, in the same order', () => {
  const items = sessionItems(turn, facts);
  assert.deepEqual(items.map(item => `${item.kind}:${item.id}${item.agentId ? `@${item.agentId}` : ''}`), [
    'request:r1', 'thinking:m1:0', 'response:m1:1', 'toolCall:m1:2', 'change:f1', 'toolCall:h2', 'subagent:agent:sub1',
    'toolCall:h3@sub1', 'change:f2@sub1', 'change:f3', 'usage:r1:usage']);
  const change = items.find(item => item.id === 'f1');
  assert.deepEqual(change && change.kind === 'change' && [change.toolCallId, change.before, change.after], ['call1', 'h0', 'h1']);
  // Without facts, stored fields are absent, not guessed.
  assert.equal(sessionItems(turn).some(item => 'basis' in item || 'before' in item), false);
});

test('sessionLinks: each link with its basis', () => {
  const links = sessionLinks(sessionItems(turn, facts), 's1', [{ sha: 'c1', steps: [{ session: 's1', before: 'h0', after: 'h1' }] },
    { sha: 'c2', steps: [{ session: 'other', before: null, after: 'h9' }] }]);
  assert.deepEqual(links.map(l => `${l.kind} ${l.from} -> ${l.to} (${l.basis})`), [
    'answers r1 -> m1:1 (recorded-turn)',
    'called m1:1 -> m1:2 (same-message)',
    'changed m1:2 -> f1 (observed-during-tool)',
    'produced r1 -> f1 (observed-during-tool)',
    'committed f1 -> c1 (file-hash)',
    'called r1 -> h2 (in-turn)',
    'called agent:sub1 -> h3 (in-turn)',
    'changed h3 -> f2 (observed-during-tool)',
    'produced r1 -> f2 (observed-during-tool)',
    'produced r1 -> f3 (external-or-unknown)',
  ]);
});

test('repositories over a store that is not git: own before the team\'s copy, history, and the merge rule on real versions', () => {
  const data = memoryData();
  const c = 'c'.repeat(40);
  const base = data.records.write(JSON.stringify(record()), 'base');
  data.records.set('team', c, base);
  assert.equal(data.records.text(c), JSON.stringify(record()));
  const mine = data.records.put(c, JSON.stringify(record({ guide: guide('mine') })), 'mine', base);
  assert.deepEqual([...data.records.known()], [[c, mine]]);
  assert.deepEqual(data.records.history(mine), [mine, base]);
  assert.deepEqual(data.records.history(mine, base), [mine]);
  assert.equal(data.records.descends(base, mine), true);
  assert.equal(data.records.descends(mine, base), false);
  // The same rule bringRecords asks, on these versions: this one builds on the team's, so it stays.
  const at = (version: string): Stored => ({ version, record: () => JSON.parse(data.records.at(version)!.toString('utf8')), bytes: () => data.records.at(version) });
  assert.deepEqual(settleRecord(at(mine), at(base), (a, b) => data.records.descends(a, b)), { do: 'keep' });
  assert.deepEqual(settleRecord(at(base), at(mine), (a, b) => data.records.descends(a, b)), { do: 'take', guideLost: false });
  // Links, sessions and the deletion list, the same way.
  data.links.put(c, '{"from":["a"]}', 'link');
  assert.equal(data.links.readAll('own').get(c)?.toString('utf8'), '{"from":["a"]}');
  const s = data.sessions.write({ 'session.wisdom-share': Buffer.from('share'), 'meta.json': '{}' }, 'session');
  data.sessions.set('team', 'rec/s1', s);
  assert.equal(data.sessions.file(data.sessions.list('team').get('rec/s1')!, 'session.wisdom-share')?.toString('utf8'), 'share');
  data.sessions.drop('team', 'rec/s1');
  assert.equal(data.sessions.list('team').size, 0);
  data.deletions.set(data.deletions.write('[]', 'none'));
  assert.equal(data.deletions.read()?.toString('utf8'), '[]');
  // A pointer moves only from where the caller last saw it.
  assert.throws(() => data.records.set('own', c, base, 'not-there'), /moved/);
});
