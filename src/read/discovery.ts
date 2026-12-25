import path from 'node:path';
import { forRecord, type CopyNote, type Lookup, type SessionStore, type SharedInfo, type SharedSession } from '../storage/store.js';
import { ledgerSchema, type LedgerRecord, type LedgerRequest, type Manifest } from '../core/schema.js';
import { EvidenceReader, evidenceVersion } from '../storage/evidence.js';
import { readingOnce } from '../storage/session-files.js';
import { betterResult, conversation, type Change, type Subagent, type TurnItem } from './conversation.js';
import { nameOne } from './names.js';
import { SearchIndex, type KeptTurn, type SearchHit, type SearchQuery, type SearchSession, type SearchTurn } from './search.js';
import { adapter, sessionPlace } from '../harnesses/index.js';
import { agentWork, explainsAll, lastPoint, projectOf, readCommit, type CommitRecord, type RecordStep } from '../team/commits.js';
import { attribute } from '../commit-rules/attribution.js';
import { sessionItems, type AssembledTurn } from '../session-model/session.js';
import { sessionLinks } from '../session-model/links.js';
import { applyFilters } from '../read-filters/apply.js';
import type { LoadedFilters } from '../read-filters/load.js';
import { gitText, patchId, readPolicy, recorderIn, refSafe } from '../team/gitrefs.js';
import { commitData } from '../commit-data/index.js';
import { addedTo, carriedRecords, followLinks, linkWords, readLink, type CommitLink, type Linked } from '../team/links.js';
import { plainGuide, problemSummary, writtenBy } from '../team/plain.js';

/** The agent-facing ledger. Two moves over one session: glance (its shape and one entry
 * per turn) and open (one position, whole). Responses are plain text in recorded order.
 * Nothing is summarized or reworded; tool outputs and patches are never cut by a rule.
 * The only limit is the ceiling below, and a limited response says exactly where to continue.
 */
export const CEILING = 80_000;
/** A longer line is split so the ceiling can always be met; continued pieces start with ⤷. */
const WRAP = 2_000;
const INDENT = '    ';

type Tool = Extract<TurnItem, { kind: 'tool' }>;
type Context = { captures: SessionStore; version: number; manifest: Manifest; reader: EvidenceReader; copy?: CopyNote };

/** `shared` lists sessions imported from share files, for the plain session list only. `copy`:
 * which of a session's copies this store is, when there are several (policy 5.39). */
export function ledger(captures: SessionStore, input: unknown, shared: SharedSession[] = [],
  stores: Lookup = id => captures.database.manifests().some(m => m.captureId === id) ? captures : undefined,
  copy?: CopyNote, filters?: LoadedFilters): string {
  return readingOnce(() => answer(captures, input, shared, stores, copy, filters));
}

function answer(captures: SessionStore, input: unknown, shared: SharedSession[], stores: Lookup, copy?: CopyNote, filters?: LoadedFilters): string {
  const parsed = ledgerSchema.safeParse(input);
  if (!parsed.success) throw new Error(`Invalid ledger request. ${parsed.error.issues.map(i => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ')}. `
    + 'Use { glance: true } to list sessions, { capture, glance: true } for one session, or { capture, open: "t1" }.');
  const request = parsed.data;
  if (!!request.glance === !!request.open) throw new Error('Send exactly one of glance or open.');
  if ((request.filter || request.raw) && !request.open) throw new Error('filter and raw go with open: { capture, open: "t3", filter: ["test-failures"] }.');
  if (request.filter && request.raw) throw new Error('Send either filter or raw: raw shows every item whole.');
  if (request.filter && !filters) throw new Error('Filters are found and run by the daemon: read through wisdom open or the ledger tool.');
  const version = evidenceVersion(captures, request.at);
  if (request.commit !== undefined) {
    if (!request.glance || request.capture) throw new Error('commit goes with glance and no capture: { glance: true, commit: "HEAD" }.');
    if (request.search || request.file !== undefined || request.since !== undefined) throw new Error('Send either commit or search, file and since.');
    return commitGlance(captures, version, request.commit, request.from, stores);
  }
  if (request.search || request.file !== undefined || request.since !== undefined) {
    if (!request.glance || request.capture) throw new Error('search, file and since go with glance and no capture: { glance: true, search: ["session naming", "rename session"] }.');
    if (!request.search && request.file === undefined) throw new Error('since goes with search or file.');
    return searchGlance(captures, version, request, shared);
  }
  if (request.glance && !request.capture) return sessions(captures, version, shared, request.from);
  if (!request.capture) throw new Error('open needs capture: an ID from glance, or "latest".');
  const manifest = resolveCapture(captures, request.capture, version);
  const context: Context = { captures, version, manifest, reader: new EvidenceReader(captures), copy };
  return request.glance ? glance(context, request.from) : open(context, request.open!, request.from, request.raw ? undefined : filters);
}

/** No session here goes by the name asked for: another place may be asked (team-store/ask.ts). */
export class NoSession extends Error {}

export function resolveCapture(captures: SessionStore, ref: string, version: number): Manifest {
  const manifests = captures.database.manifests();
  if (!manifests.length) throw new NoSession('No sessions are recorded yet.');
  if (ref === 'latest') {
    // A session nobody prompted has nothing to read; it stays listed by a plain glance.
    const prompted = new Set(captures.database.sql.prepare(`SELECT DISTINCT capture_id AS id FROM records
      WHERE type='input' AND json_extract(body,'$.agentId') IS NULL AND revision<=?`).all(version).map(row => String(row.id)));
    const candidates = manifests.filter(m => prompted.has(m.captureId));
    return (candidates.length ? candidates : manifests).reduce((a, b) => b.startedAt > a.startedAt ? b : a);
  }
  const named = nameOne(ref, manifests);
  if (named) return named;
  throw new NoSession(`No session matches "${ref}". Glance without capture to list sessions.`);
}

// ---------- response assembly ----------

/** Cut at a line boundary under the ceiling. The footer is the only place a response
 * says whether it is complete, and it names the exact request that continues it.
 * `breaks` also ends a response where a page of results ends: each is the index in `lines` of a
 * page's first line, so a page holds whole results however its lines are split.
 */
function respond(lines: string[], from: number | undefined, next: LedgerRequest, breaks: number[] = []): string {
  const all: string[] = [];
  const at: number[] = [];
  let wrapped = false;
  for (const line of lines) {
    at.push(all.length);
    if (line.length <= WRAP) { all.push(line); continue; }
    wrapped = true;
    for (let i = 0; i < line.length; i += WRAP) all.push((i ? '⤷ ' : '') + line.slice(i, i + WRAP));
  }
  const start = (from ?? 1) - 1;
  if (start > 0 && start >= all.length) throw new Error(`from ${from} is past the end: this response has ${all.length} lines.`);
  let end = start, size = 0;
  const stop = breaks.map(b => at[b]).find(b => b > start) ?? all.length;
  while (end < Math.min(all.length, stop) && (end === start || size + all[end].length + 1 <= CEILING)) size += all[end++].length + 1;
  const footer = end < all.length
    ? `limited · lines ${start + 1}–${end} of ${all.length} · continue: ${JSON.stringify({ ...next, from: end + 1 })}`
    : start > 0 ? `complete · lines ${start + 1}–${end} of ${all.length}` : `complete · ${all.length} ${all.length === 1 ? 'line' : 'lines'}`;
  return [...all.slice(start, end), '', footer + (wrapped ? ' · lines over 2,000 characters are split; ⤷ marks a continued piece' : '')].join('\n');
}

/** A body under its label: one line beside the label, more lines indented below it.
 * `lead` replaces the indent on the first line only (a turn's position).
 */
function block(out: string[], indent: string, label: string, text: string | undefined, lead = indent): void {
  if (text === undefined) return;
  const lines = text.replace(/(\r?\n)+$/, '').split(/\r?\n/);
  if (lines.length === 1) out.push(`${lead}${label.padEnd(8)}  ${lines[0]}`);
  else { out.push(`${lead}${label}`); for (const line of lines) out.push(`${indent}${INDENT}${line}`); }
}

const number = (n: number) => n.toLocaleString('en-US');
const minute = (iso?: string) => iso ? iso.slice(0, 16).replace('T', ' ') + 'Z' : '';
const plural = (n: number, word: string) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;
const short = (id: string) => id.slice(0, 8);
const ms = (value?: number) => value === undefined ? '' : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`;

function rows(context: Context, where: string, bindings: (string | number)[] = []): LedgerRecord[] {
  return context.captures.database.records(`capture_id=? AND revision<=? AND ${where}`,
    [context.manifest.captureId, context.version, ...bindings], 'ORDER BY seq');
}

function json(context: Context, record: LedgerRecord): any {
  try { const raw = context.reader.read(record, 'data'); return raw === undefined ? undefined : JSON.parse(raw); }
  catch { return undefined; }
}

// ---------- session structure ----------

interface Shape {
  turns: LedgerRecord[];
  agents: string[];
  /** Main turn each subagent belongs to (by its spawning call, or its first linked record). */
  agentTurn: Map<string, string | undefined>;
  records: LedgerRecord[];
}

const structureTypes = ['input', 'tool_started', 'tool_finished', 'file_change', 'gap', 'subagent_started', 'subagent_stopped', 'agent_settled', 'usage'];

/** Turns are the user's own inputs, in recorded order; subagents are numbered by first appearance. */
function shape(context: Context): Shape {
  const records = rows(context, `(type IN (${structureTypes.map(() => '?').join(',')}) OR (type IN ('message','source_record') AND role='assistant'))`, structureTypes)
    .filter(r => !r.internalAgent);
  const turns = records.filter(r => r.type === 'input' && !r.agentId);
  const turnIds = new Set(turns.map(t => t.id));
  const agents: string[] = [];
  for (const r of records) if (r.agentId && !agents.includes(r.agentId) && r.type !== 'usage') agents.push(r.agentId);
  const agentTurn = new Map<string, string | undefined>();
  for (const agent of agents) {
    const spawn = records.find(r => r.type === 'tool_finished' && r.childAgentId === agent && r.requestId && turnIds.has(r.requestId));
    const linked = records.find(r => r.agentId === agent && r.requestId && turnIds.has(r.requestId));
    const first = records.find(r => r.agentId === agent)!;
    const before = turns.filter(t => t.seq < first.seq).at(-1);
    agentTurn.set(agent, spawn?.requestId ?? linked?.requestId ?? before?.id);
  }
  return { turns, agents, agentTurn, records };
}

/** Per call: the start, and the result a hook reported (preferred) or the transcript established. */
function calls(records: LedgerRecord[]) {
  const finishes = new Map<string, LedgerRecord>();
  for (const r of records) if (r.type === 'tool_finished' && r.toolCallId) {
    if (betterResult(finishes.get(r.toolCallId), r)) finishes.set(r.toolCallId, r);
  }
  const started = new Map<string, LedgerRecord>();
  for (const r of records) if (r.type === 'tool_started' && r.toolCallId && !started.has(r.toolCallId)) started.set(r.toolCallId, r);
  const list = [...started.values()];
  return { count: list.length, failed: list.filter(r => finishes.get(r.toolCallId!)?.isError === true).length,
    pending: list.filter(r => !finishes.has(r.toolCallId!)).length };
}

function changeFacts(records: LedgerRecord[]): string {
  const changes = records.filter(r => r.type === 'file_change');
  if (!changes.length) return 'no changes';
  const paths = [...new Set(changes.map(c => c.worktree ? `${c.path ?? '?'} in worktree ${c.worktree}` : c.path ?? '?'))];
  const outside = changes.filter(c => c.attribution === 'external-or-unknown').length;
  return `changed ${paths.join(', ')}${outside ? ` (${plural(outside, 'change')} outside any tool call)` : ''}`;
}

function callFacts(records: LedgerRecord[], recording: boolean): string {
  const c = calls(records);
  return [c.count ? plural(c.count, 'tool call') : 'no tool calls', c.failed ? `${number(c.failed)} failed` : '',
    c.pending ? `${number(c.pending)} ${recording ? 'pending' : 'without a recorded result'}` : ''].filter(Boolean).join(' · ');
}

/** Tokens once per model response; native history from before the capture is excluded. */
function tokens(records: LedgerRecord[]): { total: number; cost?: number; callsAfterCost: number } {
  const seen = new Set<string>();
  let total = 0, cost: number | undefined, sessionCost: number | undefined, callsAfterCost = 0;
  for (const r of records) {
    if (r.type !== 'usage' || !r.usage || r.beforeCapture) continue;
    if (r.usageScope === 'session-total') { sessionCost = r.usage.costUsd; callsAfterCost = 0; continue; }
    const key = `${r.agentId ?? ''}:${r.usageKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // A subagent's usage is indexed when it stops, so its place in the records is not its time.
    if (!r.agentId) callsAfterCost++;
    total += r.usage.input + r.usage.cacheRead + r.usage.cacheWrite + r.usage.output;
    if (typeof r.usage.costUsd === 'number') cost = (cost ?? 0) + r.usage.costUsd;
  }
  // A harness's running total is only as new as its last report.
  return { total, cost: sessionCost ?? cost, callsAfterCost: sessionCost === undefined ? 0 : callsAfterCost };
}

/** An input says so when it is not a person's prompt seen live: a notice the harness wrote,
 * or a prompt read from the session file because no hook reported it. */
const inLabel = (turn: LedgerRecord) => {
  const notes = [turn.notice ? 'harness notice' : '', turn.inputBasis === 'session-file' ? 'from session file' : ''].filter(Boolean);
  return notes.length ? `in (${notes.join(', ')})` : 'in';
};

/** Where a change happened, when that is a linked worktree: its path is relative to it. */
const place = (change: { path?: string; worktree?: string; branch?: string }) =>
  `${change.path ?? '?'}${change.worktree ? ` in worktree ${change.worktree}${change.branch ? ` (branch ${change.branch})` : ''}` : ''}`;

function inputText(context: Context, record: LedgerRecord): string {
  const data = json(context, record);
  if (data === undefined) return `[input body unavailable · ${record.summary}]`;
  return (data.text ?? '') + (data.images?.length ? `\n[${plural(data.images.length, 'image')} attached]` : '');
}

function lastReply(context: Context, records: LedgerRecord[]): string | undefined {
  const reply = records.filter(r => ['message', 'source_record'].includes(r.type) && r.role === 'assistant' && r.summary).at(-1);
  if (reply) return reply.summary.length >= 240 ? reply.summary + '…' : reply.summary;
  const settled = records.filter(r => r.type === 'agent_settled').at(-1);
  const text = settled ? json(context, settled)?.lastAssistantMessage : undefined;
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  return (flat.length > 240 ? flat.slice(0, 240) + '…' : flat) + ' (from hook)';
}

/** What reading Wisdom cost this session: its calls to the ledger (the MCP tool, or a shell
 * running `wisdom glance`/`open`/`guide`/`check`) and how much text they returned. Tokens are
 * estimated at four characters each; the harness's own counts include them, unseparated. */
const shellTools = /^(bash|shell|shell_command|exec_command|powershell|local_shell)$/i;
const wisdomCommand = /(?:\bwisdom(?:\.cmd)?|cli\.js["']?)\s+(?:[^|;&\n]*\s)?(?:glance|open|guide|check)\b/;
function shellCommand(context: Context, record: LedgerRecord): string {
  const input = json(context, record)?.input;
  const command = input?.command ?? input?.cmd;
  return Array.isArray(command) ? command.join(' ') : String(command ?? '');
}
function wisdomReads(context: Context, records: LedgerRecord[]): { calls: number; chars: number } {
  let calls = 0, chars = 0;
  const finishes = new Map<string, LedgerRecord>();
  for (const r of records) if (r.type === 'tool_finished' && r.toolCallId && betterResult(finishes.get(r.toolCallId), r)) finishes.set(r.toolCallId, r);
  for (const r of records) {
    if (r.type !== 'tool_started' || !r.toolName || !r.toolCallId) continue;
    let reads = /(^|__)ledger$/.test(r.toolName);
    if (!reads && shellTools.test(r.toolName)) {
      reads = wisdomCommand.test(shellCommand(context, r));
    }
    if (!reads) continue;
    calls++;
    const finish = finishes.get(r.toolCallId);
    if (finish && !finish.resultBasis) {
      try { chars += context.reader.read(finish, 'data')?.length ?? 0; } catch { /* unreadable: counted as a call only */ }
    }
  }
  return { calls, chars };
}

// ---------- glance ----------

function sessions(captures: SessionStore, version: number, shared: SharedSession[], from?: number): string {
  // Only the sessions that had a record at this version: one begun later is not in it.
  const existed = captures.database.sessionVersions(version);
  const manifests = captures.database.manifests().filter(m => existed.has(m.captureId)).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!manifests.length && !shared.length) return respond(['No sessions are recorded yet.'], from, { glance: true, at: version });
  const counts = new Map(captures.database.sql.prepare(`SELECT capture_id AS id, count(*) AS n FROM records
    WHERE type='input' AND json_extract(body,'$.agentId') IS NULL AND revision<=? GROUP BY capture_id`).all(version)
    .map(row => [String(row.id), Number(row.n)]));
  const lines: string[] = [];
  if (manifests.length) lines.push(`sessions · ${number(manifests.length)}, newest first · version ${version}`, '');
  for (const m of manifests) {
    lines.push(`${m.captureId}  ${m.harness}  ${m.status}  ${minute(m.startedAt)}  ${plural(counts.get(m.captureId) ?? 0, 'turn')}  ${m.workspaceRoot}`);
  }
  // Shares have versions of their own, so this list's version does not cover them. A teammate's
  // session that a team fetch brought belongs to its commits: counted, not listed (policy 5.41).
  const listed = shared.filter(s => !s.fetched);
  const fetched = shared.filter(s => s.fetched).length;
  if (listed.length) {
    lines.push(...(manifests.length ? [''] : []), `shared with you · ${plural(listed.length, 'share')}, read-only, each named by its share ID`, '');
    for (const s of [...listed].sort((a, b) => b.sharedAt.localeCompare(a.sharedAt) || b.startedAt.localeCompare(a.startedAt))) {
      lines.push(`${s.name}  ${s.harness}  ${minute(s.startedAt)}  ${plural(s.turns, 'turn')}  session ${s.captureId}  from ${s.project}, shared ${minute(s.sharedAt)}`);
    }
  }
  if (fetched) lines.push(...(manifests.length || listed.length ? [''] : []),
    `fetched for commits · ${number(fetched)} ${fetched === 1 ? "teammate's session" : "teammates' sessions"}, not listed: read them through their commits (wisdom glance --commit <commit>, or wisdom view commits), or glance one by its ID`);
  lines.push('', `To read one, glance its ID or its first 8 characters${listed.length ? '; a share, its share ID' : ''}.`);
  return respond(lines, from, { glance: true, at: version });
}


/** How a shared copy introduces itself: whose it is, that it is read-only, and what the sender redacted. */
function sharedLines(shared: SharedInfo): string[] {
  return [`shared copy from ${shared.project}, shared ${minute(shared.sharedAt)} · read-only, as recorded on the sender's machine`,
    ...(shared.redactions ? [`redacted by sender ×${shared.redactions}${shared.patchesEdited.length ? ` · patches edited by redaction: ${shared.patchesEdited.join(', ')}` : ''}`] : [])];
}

function glance(context: Context, from?: number): string {
  const { manifest, version } = context;
  const { shared } = context.captures;
  const ledger = context.captures.get(manifest.captureId);
  const { turns, agents, agentTurn, records } = shape(context);
  const recording = manifest.status === 'recording';
  const main = records.filter(r => !r.agentId);
  const t = tokens(records);
  const lines: string[] = [
    `session ${manifest.captureId} · ${manifest.harness}${manifest.harnessVersion ? ` ${manifest.harnessVersion}` : ''} · ${manifest.status}${manifest.endReason ? ` (${manifest.endReason})` : ''} · version ${version}`,
    // Connected, the agent's own resume records (the project's hooks load). A session from an
    // earlier version's separate login loads its hooks only from that home, which handoff sets.
    // A shared copy is someone else's recording: it can be read, not resumed.
    ...(shared ? [...sharedLines(shared), ...context.copy?.lines ?? []] : [!manifest.source || sessionPlace(context.captures.dataDir, manifest.harness, manifest.source) === 'project'
      ? `resume with: ${adapter(manifest.harness).resume(manifest.captureId).join(' ')} (in ${manifest.workspaceRoot})`
      : `continue with: wisdom handoff ${manifest.captureId} (it ran in Wisdom's separate login)`]),
    `workspace ${manifest.workspaceRoot}`,
    `started ${minute(manifest.startedAt)}${manifest.endedAt ? ` · ended ${minute(manifest.endedAt)}` : ''}`,
    // A handoff that resumed this session took effect at the turn after it.
    ...rows(context, "type='session_link'").map(({ summary, link, seq }) =>
      link?.kind === 'continued-after' ? `${summary} · at t${turns.filter(turn => turn.seq < seq).length + 1}` : summary),
    [plural(turns.length, 'turn'), callFacts(records, recording), plural(records.filter(r => r.type === 'file_change').length, 'change'),
      plural(agents.length, 'subagent'), `${number(t.total)} tokens`, t.cost === undefined ? '' : `$${t.cost.toFixed(4)} reported${t.callsAfterCost ? ` before the last ${plural(t.callsAfterCost, 'model call')}` : ''}`].filter(Boolean).join(' · '),
  ];
  const reads = wisdomReads(context, records);
  if (reads.calls) lines.push(`read Wisdom · ${plural(reads.calls, 'call')} · ${plural(reads.chars, 'character')} returned, about ${number(Math.ceil(reads.chars / 4))} tokens`);
  if (!ledger.files.exists()) lines.push('evidence folder missing: inputs, outputs and patches cannot be read');
  // A kind that repeats three or more times is one line with its count, first and last.
  // Every gap stays a record; only the glance line is shared.
  const gaps = records.filter(r => r.type === 'gap');
  const byKind = new Map<string, LedgerRecord[]>();
  for (const gap of gaps) {
    const kind = gap.summary.split(':', 1)[0];
    byKind.set(kind, [...byKind.get(kind) ?? [], gap]);
  }
  for (const same of byKind.values()) {
    if (same.length < 3) for (const gap of same) lines.push(`not recorded  ${gap.summary} (seq ${gap.seq})`);
    else {
      const [first, last] = [same[0], same.at(-1)!];
      const detail = (gap: LedgerRecord) => gap.summary.slice(gap.summary.indexOf(':') + 1);
      lines.push(`not recorded  ${first.summary.split(':', 1)[0]} ×${same.length} · first (seq ${first.seq}): ${detail(first)} · last (seq ${last.seq}): ${detail(last)}`);
    }
  }
  for (const gap of ledger.recoveryGaps) lines.push(`not recorded  ${gap}`);

  const byTurn = (id: string) => main.filter(r => r.requestId === id);
  turns.forEach((turn, index) => {
    const own = byTurn(turn.id);
    lines.push('');
    block(lines, INDENT, inLabel(turn), inputText(context, turn), `t${index + 1}`.padEnd(4));
    const out = lastReply(context, own);
    if (out) lines.push(`${INDENT}out       ${out}`);
    lines.push(`${INDENT}${[callFacts(own, recording), changeFacts(own)].join(' · ')}`);
    agents.forEach((agent, i) => {
      if (agentTurn.get(agent) !== turn.id) return;
      const work = records.filter(r => r.agentId === agent);
      const type = work.filter(r => r.type === 'subagent_started' || r.type === 'subagent_stopped')
        .map(r => json(context, r)?.agentType).find(t => typeof t === 'string' && t);
      lines.push(`${INDENT}subagent a${i + 1}${type ? ` (${type})` : ''} · ${callFacts(work, recording)} · ${changeFacts(work)}`);
    });
  });

  const outside = main.filter(r => !r.requestId && ['file_change', 'tool_started', 'tool_finished'].includes(r.type));
  const outsideWork = outside.some(r => r.type !== 'tool_finished');
  const unplaced = agents.filter(agent => !agentTurn.get(agent));
  if (outsideWork || unplaced.length) {
    lines.push('', `outside   ${[outsideWork ? `${callFacts(outside, recording)} · ${changeFacts(outside)}` : '',
      unplaced.length ? `subagents ${unplaced.map(a => `a${agents.indexOf(a) + 1}`).join(', ')}` : ''].filter(Boolean).join(' · ')} · open "outside"`);
  }
  if (!turns.length && !outsideWork && !unplaced.length) lines.push('', 'No turns recorded yet.');
  return respond(lines, from, { capture: context.copy?.as ?? manifest.captureId, glance: true, at: version });
}

// ---------- search ----------

/** Results on one page, four lines each. */
const PAGE = 10, RESULT = 4;
/** A word in a match line longer than this is shown by its start: the turn, opened, has it whole. */
const LONG_WORD = 100;
/** How many answered searches are kept, so reading on through their pages searches nothing again. */
const KEPT_ANSWERS = 20;

/** A search answered at one version: its lines, each result's text filled in as its page is read.
 * A result's text comes from its row in `index`; a row still there is the same turn at the same
 * text, since a changed turn gets a new row and a row number is never given twice. */
interface Answer { index: SearchIndex; lines: string[]; head: number; hits: SearchHit[]; filled: boolean[]; render: (hit: SearchHit) => string;
  /** Each page's first line after the first page, in `lines`; and where each page starts once long lines are split. */
  breaks: number[]; starts: number[] }

/** `now` follows the newest version; it is built by the first search, not before. `old` is the
 * last older version searched with no kept answer, so reading on at a pinned version never undoes
 * `now`. `answers` are the last searches answered, by request and version. */
interface Held { now: SearchIndex; old?: { version: number; index: SearchIndex }; answers: Map<string, Answer>; building?: Promise<void> }
const indexes = new WeakMap<SessionStore, Held>();

function searchIndexes(captures: SessionStore): Held {
  return indexes.get(captures) ?? indexes.set(captures, { now: new SearchIndex(), answers: new Map() }).get(captures)!;
}

/** After a deletion or a fetch: only these sessions stay in memory, and no kept answer survives. */
export function keepSearched(captures: SessionStore, ids: string[]): void {
  const held = indexes.get(captures);
  if (!held) return;
  held.answers.clear();
  held.now.keep(new Set(ids));
  held.old?.index.keep(new Set(ids));
}

/** `id`: the name the index keys it by and a read opens it with (a share ID, a fetched session's
 * name); `captureId`: the session ID inside its store, as recorded. */
type Source = { id: string; captureId: string; store: SessionStore; shared?: SharedSession };

/** This project's sessions, then every share and fetched session, each under its own name, so one
 * session ID held twice (yours and a teammate's, two shares) is two sources (policy 5.41). */
function searchSources(captures: SessionStore, shared: SharedSession[]): Source[] {
  const own = captures.database.manifests().map(m => m.captureId);
  // A shared copy's versions are its own: it is read as it was imported.
  return [...own.map(id => ({ id, captureId: id, store: captures })), ...shared.map(s => ({ id: s.name, captureId: s.captureId, store: s.store, shared: s }))];
}

function searchSessions(sources: Source[], captures: SessionStore, version: number): SearchSession[] {
  const versions = new Map<SessionStore, Map<string, number>>();
  return sources.flatMap(({ id, captureId, store }) => {
    const at = store === captures ? version : store.database.revision;
    const newest = (versions.get(store) ?? versions.set(store, store.database.sessionVersions(at)).get(store)!).get(captureId);
    return newest === undefined ? [] : [{ id, stamp: `${store.dataDir}/${captureId}@${newest}`,
      turns: held => readingOnce(() => searchTurns({ captures: store, version: at, manifest: store.get(captureId).manifest, reader: new EvidenceReader(store) }, held)) }];
  });
}

/** A search as the index takes it: `file` from the project's top, `since` the moment its day
 * starts here (local midnight), so the answer says exactly what it covered. */
interface Asked extends SearchQuery { day?: string }

function searchQuery(request: LedgerRequest, captures: SessionStore): Asked {
  const asked: Asked = { phrases: request.search ?? [] };
  if (request.file !== undefined) {
    let file = request.file.trim();
    if (path.isAbsolute(file)) {
      const root = path.dirname(path.resolve(captures.dataDir));
      const inside = path.relative(root, file);
      if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`file ${JSON.stringify(request.file)} is not inside this project (${root}): give a path in it, such as src/cli.ts.`);
      file = inside;
    }
    file = file.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (!file || file === '.') throw new Error('file names a file or a folder in the project, such as src/cli.ts or src.');
    asked.file = file;
  }
  if (request.since !== undefined) {
    const [year, month, date] = request.since.split('-').map(Number);
    const day = new Date(year, month - 1, date);
    if (day.getFullYear() !== year || day.getMonth() !== month - 1 || day.getDate() !== date) throw new Error(`since ${request.since} is not a day of the calendar: use one such as 2026-11-30.`);
    asked.since = day.toISOString();
    asked.day = request.since;
  }
  return asked;
}

/** The same search at the same version, over the same shared copies: the same answer. */
function answerKey(asked: Asked, version: number, sources: Source[], captures: SessionStore): string {
  const copies = sources.filter(s => s.store !== captures).map(s => `${s.id}@${s.store.database.revision}`);
  return JSON.stringify([asked.phrases, asked.file ?? null, asked.since ?? null, version, copies]);
}

/** Before a search, in the daemon: bring the index up to the newest version one session at a
 * time, letting hooks and other requests in between, so the first search after a start does not
 * hold everything else up while it reads every session. Searches that arrive meanwhile wait for
 * the same build. Nothing to do when the request is a kept answer's next page. */
export async function prepareSearch(captures: SessionStore, input: unknown, shared: SharedSession[] = []): Promise<void> {
  const parsed = ledgerSchema.safeParse(input);
  if (!parsed.success) return;
  const request = parsed.data;
  if (!request.glance || request.capture || request.commit !== undefined || (!request.search && request.file === undefined)) return;
  let asked: Asked;
  try { asked = searchQuery(request, captures); } catch { return; }
  const held = searchIndexes(captures);
  const sources = searchSources(captures, shared);
  const version = request.at ?? captures.database.revision;
  if (held.answers.has(answerKey(asked, version, sources, captures))) return;
  held.building ??= (async () => {
    const wanted = searchSessions(sources, captures, captures.database.revision);
    held.now.keep(new Set(wanted.map(s => s.id)));
    for (const session of wanted) {
      held.now.refresh(session);
      await new Promise(resolve => setImmediate(resolve));
    }
  })().finally(() => { held.building = undefined; });
  await held.building;
}

/** Turns across sessions that hold the words, or changed the file, best first. Each result
 * names the position that opens it; the turn itself is the evidence. */
function searchGlance(captures: SessionStore, version: number, request: LedgerRequest, shared: SharedSession[]): string {
  const asked = searchQuery(request, captures);
  const sources = searchSources(captures, shared);
  const held = searchIndexes(captures);
  const key = answerKey(asked, version, sources, captures);
  const kept = held.answers.get(key);
  if (kept) {
    const text = answerPage(kept, request, version);
    if (text !== undefined) {
      held.answers.delete(key); held.answers.set(key, kept);
      return text;
    }
    held.answers.delete(key);
  }
  const wanted = searchSessions(sources, captures, version);
  let index = held.now;
  if (version < captures.database.revision) {
    if (held.old?.version !== version) {
      // Answers read from the index being replaced go with it, so no more than one old index is ever held.
      for (const [k, answer] of held.answers) if (answer.index === held.old?.index) held.answers.delete(k);
      held.old = { version, index: new SearchIndex() };
    }
    index = held.old.index;
  }
  index.sync(wanted, index === held.now ? undefined : held.now);

  const { phrases } = asked;
  const sourceOf = new Map(sources.map(s => [s.id, s]));
  const hits = index.find(asked);
  const all = hits.filter(hit => hit.match?.all).length;
  const what = [phrases.map(p => JSON.stringify(p)).join(', '), asked.file === undefined ? '' : `changed ${JSON.stringify(asked.file)}`,
    asked.since ? `since ${asked.day} (from ${minute(asked.since)}, midnight here)` : ''].filter(Boolean).join(' · ');
  const lines = [`search · ${what} · ${phrases.length ? `${plural(all, 'turn')} with all the words${hits.length > all ? `, ${number(hits.length - all)} with some` : ''}, best first` : `${plural(hits.length, 'turn')}, newest first`} · version ${version}`,
    ...[...index.failed].sort(([a], [b]) => a.localeCompare(b)).map(([id, why]) => `not searched: session ${id}, which could not be read: ${why.replace(/\s+/g, ' ')}`),
    ...[...index.partial].sort(([a], [b]) => a.localeCompare(b)).map(([id, positions]) => `searched in part: ${positions.join(', ')} in session ${id}, of which some could not be read; the next search reads them again`)];
  // A session ID is shortened as glance takes it; a share's or a fetched session's own name is said whole.
  const shortIds = sources.filter(s => s.id === s.captureId).map(s => short(s.id));
  const name = (id: string) => sourceOf.get(id)?.captureId !== id || shortIds.filter(s => s === short(id)).length > 1 ? id : short(id);
  if (hits.length) lines.push(`To read one, open its position, such as ${JSON.stringify({ capture: name(hits[0].session), open: hits[0].position })}. A result says where the words are, not that it answers the question.`);
  lines.push('');
  const head = lines.length;
  const render = (hit: SearchHit) => {
    const match = index.snippet(hit);
    const line = `${INDENT}match     ${match ? `${match.from === 'files' ? 'changed file' : match.from === 'commands' ? 'command' : match.from}${hit.match!.all ? '' : ' (some of the words)'}: ${match.text.split(' ').map(word => word.length > LONG_WORD ? word.slice(0, LONG_WORD) + '…' : word).join(' ')}` : 'changed the file'}`;
    // The match says where the words are; the turn, opened, is the evidence. Kept to one unsplit
    // line, so where each result starts never depends on which ones were filled in.
    return line.length > WRAP ? line.slice(0, WRAP - 1) + '…' : line;
  };
  hits.forEach(hit => {
    const { store, captureId, shared: from } = sourceOf.get(hit.session)!;
    const harness = store.get(captureId).manifest.harness;
    const where = !from ? '' : from.fetched ? `  fetched for a commit, session ${captureId}` : `  share of session ${captureId} from ${from.project}`;
    // The match line is filled in when its page is read (`answerPage`).
    lines.push(`${hit.position} in ${name(hit.session)}  ${harness}  ${minute(hit.at)}${where}${hit.unfinished ? ' · not finished at this version' : ''} · ${hit.facts}`,
      `${INDENT}${hit.label.padEnd(8)}  ${start(hit.input)}`, `${INDENT}match     changed the file`, '');
  });
  if (!hits.length) lines.push('No turn matches. Try other words, fewer words, or a file name.');
  const breaks: number[] = [];
  for (let line = head + PAGE * RESULT; line < lines.length; line += PAGE * RESULT) breaks.push(line);
  // Where each line starts once lines over WRAP are split: the same for every page, since a match line never is.
  const at: number[] = [];
  lines.reduce((n, line) => { at.push(n); return n + Math.max(1, Math.ceil(line.length / WRAP)); }, 0);
  const answer: Answer = { index, lines, head, hits, filled: hits.map(() => false), render, breaks, starts: [0, ...breaks.map(b => at[b])] };
  // A turn still going is the one most likely to change before its page is read: its text now.
  hits.forEach((hit, i) => { if (hit.unfinished) fill(answer, i); });
  const text = answerPage(answer, request, version)!;
  held.answers.set(key, answer);
  while (held.answers.size > KEPT_ANSWERS) held.answers.delete(held.answers.keys().next().value!);
  return text;
}

function fill(answer: Answer, i: number): void {
  answer.lines[answer.head + i * RESULT + 2] = answer.render(answer.hits[i]);
  answer.filled[i] = true;
}

/** The page of a kept answer this request reads, its results' text filled in first. Undefined
 * when one of them changed since (its row is gone): the search is then run again at its version. */
function answerPage(answer: Answer, request: LedgerRequest, version: number): string | undefined {
  // Continuing reads the page it names; only that page's results need their text.
  const first = (request.from ?? 1) - 1;
  let page = 0;
  while (page + 1 < answer.starts.length && answer.starts[page + 1] <= first) page++;
  for (let i = page * PAGE; i < Math.min(answer.hits.length, (page + 1) * PAGE); i++) {
    if (answer.filled[i]) continue;
    if (!answer.index.has(answer.hits[i].row)) return undefined;
    fill(answer, i);
  }
  const { from: _from, ...again } = request;
  return respond([...answer.lines], request.from, { ...again, at: version }, answer.breaks);
}

const start = (text: string) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > 160 ? flat.slice(0, 160) + '…' : flat || '(no text)'; };

/** What search reads of each turn: the input, every reply, the commands run and the names of
 * the files changed, its subagents' included. Tool outputs, patches and thinking are not searched. */
function searchTurns(context: Context, held: ReadonlyMap<string, string> = new Map()): (SearchTurn | KeptTurn)[] {
  const { turns, agentTurn, records } = shape(context);
  const settled = records.filter(r => r.type === 'agent_settled' && !r.agentId);
  // Each record to the turn it belongs to, in one pass: its own, or its subagent's turn.
  const place = new Map(turns.map((turn, i) => [turn.id, i]));
  const owned: LedgerRecord[][] = turns.map(() => []);
  for (const r of records) {
    const i = place.get((r.agentId ? agentTurn.get(r.agentId) : r.requestId) ?? '');
    if (i !== undefined) owned[i].push(r);
  }
  return turns.map((turn, i) => {
    const own = owned[i];
    const position = `t${i + 1}`;
    const unfinished = i === turns.length - 1 && !settled.some(r => r.seq > turn.seq) && calls(own).pending > 0;
    // Everything read of a turn comes from the turn and its own records, and records are only ever
    // added (their files never change): so the turn, its place, how many records it has, its newest
    // one and whether it is finished say whether it changed. A subagent found to belong to another
    // turn moves records between turns, and changes both. The next turn's input names this one as
    // its parent, so it counts among its records, though nothing of it is read here: left out.
    const counted = own.filter(r => r.type !== 'input');
    const key = [turn.id, counted.length, counted.reduce((newest, r) => Math.max(newest, r.seq), 0), unfinished].join(':');
    if (held.get(position) === key) return { position, key, kept: true as const };
    // A part that could not be read (a file held open for a moment) leaves the turn without a
    // key: the index then reads it again at the next search, until it reads whole.
    let missed = false;
    const reader = Object.create(context.reader) as EvidenceReader;
    reader.read = (record, section) => { try { return context.reader.read(record, section); } catch (error) { missed = true; throw error; } };
    const here: Context = { ...context, reader };
    const main = own.filter(r => !r.agentId && r.requestId === turn.id);
    const replies = main.filter(r => ['message', 'source_record'].includes(r.type) && r.summary).map(r => {
      try { return here.reader.read(r, 'content') ?? r.summary; } catch { return r.summary; }
    });
    const last = main.filter(r => r.type === 'agent_settled').at(-1);
    const final = last && !replies.length ? json(here, last)?.lastAssistantMessage : undefined;
    const commands = own.filter(r => r.type === 'tool_started' && r.toolName && shellTools.test(r.toolName)).map(r => shellCommand(here, r))
      // Reading Wisdom is not work on the subject: its searches would find themselves.
      .filter(command => command && !wisdomCommand.test(command));
    const files = [...new Set(own.filter(r => r.type === 'file_change' && r.path).map(r => r.path!))];
    const input = String(json(here, turn)?.text ?? '');
    return { position, ...(missed ? { partial: true } : { key }), at: turn.sourceTimestamp ?? turn.observedAt, label: inLabel(turn),
      facts: [callFacts(own, false), files.length ? `changed ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${plural(files.length - 3, 'more file')}` : ''}` : 'no changes'].join(' · '),
      input, reply: [...replies, ...(typeof final === 'string' ? [final] : [])].join('\n'),
      commands: commands.join('\n'), files, unfinished };
  });
}

// ---------- commits ----------

/** Where a recorded change sits in its session, as a position that can be opened:
 * the call it was observed during, or its turn or subagent when no call was running. */
export function positioner(captures: SessionStore, version: number): (record: LedgerRecord) => string {
  const sessions = new Map<string, { s: Shape; items: Map<string, TurnItem[]> }>();
  return record => {
    let session = sessions.get(record.captureId);
    if (!session) {
      const context: Context = { captures, version, manifest: captures.get(record.captureId).manifest, reader: new EvidenceReader(captures) };
      session = { s: shape(context), items: new Map() };
      sessions.set(record.captureId, session);
    }
    const { s, items: cache } = session;
    const turnItems = (turnId: string) => cache.get(turnId)
      ?? cache.set(turnId, conversation(captures, { captureId: record.captureId, requestId: turnId, readVersion: version }).items).get(turnId)!;
    // A change carries its call, not its agent: a subagent's call says which subagent it was.
    const start = record.toolCallId ? s.records.find(r => r.type === 'tool_started' && r.toolCallId === record.toolCallId) : undefined;
    const agent = record.agentId ?? start?.agentId;
    let scope: string, items: TurnItem[] | undefined;
    if (agent && s.agents.includes(agent)) {
      scope = `a${s.agents.indexOf(agent) + 1}`;
      const turnId = s.agentTurn.get(agent);
      items = turnId ? findSubagent(turnItems(turnId), agent)?.items : undefined;
    } else {
      const turn = s.turns.findIndex(t => t.id === record.requestId);
      if (turn < 0) return 'outside';
      scope = `t${turn + 1}`;
      items = turnItems(record.requestId!);
    }
    const tools = (items ?? []).filter((item): item is Tool => item.kind === 'tool');
    const call = tools.findIndex(tool => tool.changes.some(change => change.id === record.id));
    return call < 0 ? scope : `${scope}/c${call + 1}`;
  };
}

/** Has the session a step cites still got that exact change? Each step is checked on its own. */
export type StepState = 'ok' | 'changed' | 'missing';
export function checkStep(stores: (id: string) => SessionStore | undefined, step: RecordStep): StepState {
  const store = stores(step.session);
  if (!store) return 'missing';
  const found = store.database.sql.prepare(`SELECT 1 FROM records WHERE capture_id=? AND type='file_change'
    AND json_extract(body,'$.afterHash') IS ? AND json_extract(body,'$.beforeHash') IS ? AND json_extract(body,'$.patchRef') IS ? LIMIT 1`)
    .get(step.session, step.after, step.before, step.patch ?? null);
  return found ? 'ok' : 'changed';
}

/** Was this commit made with this clone's git identity? Without one set, it counts as made here. */
function committedHere(project: string, sha: string): boolean {
  try {
    const committer = gitText(project, ['log', '-1', '--format=%ce', sha]);
    let me = '';
    try { me = gitText(project, ['config', 'user.email']); } catch { /* no identity set */ }
    return !me || committer === me;
  } catch { return true; }
}

/** Who reads a commit record, and from where: what a missing session or another's name means. */
export interface RecordReader {
  recorder?: string; madeHere?: boolean; deleted?: Set<string>;
  /** Set when another program handed over the sessions it has (library.ts): the name that opens one
   * of them. A session it did not hand over is one not checked, not one that is gone. */
  given?: (id: string, recorder?: string) => string | undefined;
}

/** All a commit's reply is written from. In a project git and Wisdom's refs answer it
 * (`commitGlance`); the library's caller hands over the records and links it has. */
export interface CommitFacts {
  sha: string;
  subject?: string;
  record?: CommitRecord;
  /** The commit's own link, and what its links lead to where its record does not explain it all. */
  link?: CommitLink;
  linked?: Linked[];
  /** Records its message names, when no link leads to one. */
  carried: CommitRecord[];
  lookup: Lookup;
  harnessOf?: (id: string) => string | undefined;
  /** Local mode: a record with no stored guide shows the plain one. */
  local: boolean;
  reader: RecordReader;
  /** Words after a link: whether the change was edited in the rewrite. */
  changeNote(link: CommitLink): string;
  /** The record worked out now, for a commit with none; or, where that cannot be done, what to say. */
  otherwise(): CommitRecord | string[];
  /** Which records these are the reply of: how a reader gets to another commit's, why one is not
   * here, and a last line on what was not looked at. */
  words: { another(sha: string): string; notHere: string; end?: string };
}

/** A commit, piece by piece, with the recorded steps that made each one: from the record kept
 * when the commit was made, or worked out now when there is none. */
function commitGlance(captures: SessionStore, version: number, ref: string, from: number | undefined, stores: Lookup): string {
  const project = projectOf(captures);
  const commit = readCommit(project, ref);
  // A record worked out now names this project's own sessions only; a kept one's are found through it (renderRecord).
  const harnessOf = (id: string) => captures.database.manifests().find(m => m.captureId === id)?.harness;
  const data = commitData(project);
  const keptText = data.records.text(commit.sha);
  const kept: CommitRecord | undefined = keptText ? JSON.parse(keptText) : undefined;
  // A commit git or GitHub rewrote: its links lead to the records of the commits it came from
  // (links.ts). Read first; the message's Wisdom-Record lines are the backup.
  const link = readLink(project, commit.sha);
  // Its own record ends the search only when it explains the whole commit: one built by a
  // teammate who rewrote it does not know the sessions the work was done in.
  const linked = kept && explainsAll(kept) ? undefined : followLinks(project, commit.sha);
  // Work brought in from other commits (a squash merge, a cherry-pick): the records its message
  // names through their Wisdom-Record lines, besides its own, when no link leads to a record.
  const carried = linked?.some(item => item.record) ? [] : carriedRecords(project, commit.sha, kept);
  const recorder = recorderIn(captures.dataDir);
  let deleted: Set<string>;
  try { deleted = new Set((JSON.parse(data.deletions.read()?.toString('utf8') ?? '[]') as { key: string }[]).map(d => d.key)); }
  catch { deleted = new Set(); }
  const reader = { recorder, madeHere: committedHere(project, commit.sha), deleted };
  return commitReply({
    sha: commit.sha, subject: commit.subject, record: kept, link, linked, carried, lookup: stores, harnessOf, local: !readPolicy(project), reader,
    changeNote: from => changeNote(project, commit.sha, from),
    otherwise: () => attribute(captures, version, project, commit, { made: 'now' }),
    words: { another: sha => `wisdom glance --commit ${sha.slice(0, 12)}`, notHere: 'no record of this commit is here: not pushed, or made without Wisdom (wisdom team fetch)' },
  }, version, from);
}

/** A commit's reply, from its facts alone. */
export function commitReply(facts: CommitFacts, version: number | undefined, from: number | undefined): string {
  const { sha, record: kept, link, linked, carried, lookup: stores, harnessOf, reader, words } = facts;
  const earlier = kept && linked ? addedTo(kept, linked) : linked ?? [];
  const lines: string[] = [];
  if (kept) lines.push(...renderRecord(kept, version, stores, harnessOf, facts.local, reader));
  else if (linked?.length || carried.length) {
    lines.push([`commit ${sha.slice(0, 12)}`, facts.subject, version === undefined ? '' : `version ${version}`].filter(Boolean).join(' · '), 'no record of its own', `the commit's own diff: git show ${sha.slice(0, 12)}`);
  } else {
    const other = facts.otherwise();
    lines.push(...(Array.isArray(other) ? other : renderRecord(other, version, undefined, harnessOf, false, reader)));
  }
  // A link says where it came from; the records it leads to follow where its own leaves something
  // unexplained, else how to read them.
  if (kept && link) lines.push('', `${linkWords(link)}, from ${link.from.map(sha => sha.slice(0, 12)).join(', ')}${facts.changeNote(link)}`,
    earlier.length ? 'its own record does not explain all of it; the records from before follow, as the work was then'
    : `the record${link.from.length === 1 ? '' : 's'} from before: ${link.from.map(words.another).join(' · ')}`);
  if (earlier.length) {
    const found = earlier.filter(item => item.record);
    if (!kept) lines.push('', `${linkWords(link!)}: it came from ${plural(earlier.length, 'commit')}${facts.changeNote(link!)}; ${found.length === earlier.length ? 'their records follow' : `${number(found.length)} of their records ${found.length === 1 ? 'is' : 'are'} here and follow${found.length === 1 ? 's' : ''}`}`);
    for (const item of earlier) {
      lines.push('', `── from: ${item.commit.slice(0, 12)}`);
      // A link of a link (amended, then squashed): each step says how.
      for (const step of item.via.slice(1)) lines.push(`through ${step.commit.slice(0, 12)}: ${linkWords(step)}`);
      if (!item.record) { lines.push(words.notHere); continue; }
      if (item.record.commit.sha !== item.commit) { lines.push(`its record names another commit, ${item.record.commit.sha.slice(0, 12)}, so it is not shown`); continue; }
      lines.push(...renderRecord(item.record, undefined, stores, harnessOf, false, reader));
    }
  }
  if (carried.length) {
    lines.push('', `its message carries ${plural(carried.length, 'recorded commit')} through their Wisdom-Record lines (a squash merge, say); their records follow`);
    for (const found of carried) lines.push('', `── carried: ${found.commit.sha.slice(0, 12)}`, ...renderRecord(found, undefined, stores, harnessOf, false, reader));
  }
  if (words.end) lines.push('', words.end);
  return respond(lines, from, { glance: true, commit: sha, at: version });
}

/** For a link from one commit to one: whether the change is still the same (patch-id), from the
 * old commit or the patch-id its record kept. Said only when it differs, so a reader knows the
 * commit was edited in the rewrite (an amend that changed files, a cleanup that removed one). */
function changeNote(project: string, commit: string, link: CommitLink): string {
  if (link.from.length !== 1 || link.basis === 'order') return '';
  const now = patchId(project, commit);
  let before: string | undefined;
  try { before = (JSON.parse(commitData(project).records.text(link.from[0]) ?? 'null') as CommitRecord | null)?.patchId; } catch { before = undefined; }
  before ??= patchId(project, link.from[0]);
  return now && before && now !== before ? '; its change differs from the commit it came from (edited in the rewrite)' : '';
}

/** The text of a commit record. With `stores`, every step is checked against the session it cites.
 * `local`: in local mode a kept record with agent work and no stored guide shows the plain guide,
 * built now from the record and the requests it cites, never stored. */
export function renderRecord(record: CommitRecord, version: number | undefined, lookup?: Lookup,
  harnessFallback: (id: string) => string | undefined = () => undefined, local = false,
  reader: RecordReader = {}): string[] {
  // Each session as the record names it, by its recorder: another's session under the same ID is never its evidence (policy 5.41).
  const stores = lookup && forRecord(lookup, record);
  const harnessOf = (id: string) => { try { return stores?.(id)?.get(id).manifest.harness ?? harnessFallback(id); } catch { return harnessFallback(id); } };
  // The name that opens the session this record names: its ID, or recorder/ID when the ID alone
  // would open another one here (your own, or another recorder's under the same ID; policy 5.41).
  const nameOf = (id: string) => {
    const recorder = record.sessions.find(s => s.id === id)?.recorder ?? record.recorder;
    if (reader.given) return reader.given(id, recorder);
    const named = stores?.(id);
    // What the plain ID opens: your own session first, else the one session here with that ID.
    const plain = (reader.recorder ? lookup?.(id, reader.recorder) : undefined) ?? lookup?.(id);
    return named && recorder && plain !== named ? `${recorder}/${id}` : undefined;
  };
  // A teammate reading someone else's record: "your previous commit" would be wrong (live test 5.11).
  const yours = !reader.recorder || !record.recorder || reader.recorder === record.recorder;
  const { commit } = record;
  const states = record.steps.map(step => stores ? checkStep(stores, step) : 'ok' as StepState);
  // A teammate's session that is not here was not fetched (git pull brings records, not
  // sessions): the remote's state, not a fault. One of this machine's that is gone is a fault.
  // One on the team's deletion list (as this clone last fetched it) will not come: it was deleted.
  // A machine with no recorder ID has made no record yet (making one makes the ID), so every
  // recorded session is a teammate's there.
  const teammates = new Set(record.sessions.filter(s => s.recorder && s.recorder !== reader.recorder && !reader.deleted?.has(`${s.recorder}/${refSafe(s.id)}`)).map(s => s.id));
  const notGiven = (k: number) => states[k] === 'missing' && !!reader.given;
  const unfetched = (k: number) => states[k] === 'missing' && !reader.given && teammates.has(record.steps[k].session);
  const used = new Map<string, string[]>();
  const describe = (indexes: number[]): string => {
    const bySession = new Map<string, string[]>();
    for (const k of indexes) {
      const step = record.steps[k];
      const seen = used.get(step.session) ?? used.set(step.session, []).get(step.session)!;
      if (!seen.includes(step.position)) seen.push(step.position);
      const notes = [step.attribution === 'observed-during-tool' ? '' : step.attribution === 'reported-by-harness' ? 'reported by the harness' : 'changed outside any recorded step',
        states[k] === 'changed' ? 'changed since the commit' : unfetched(k) ? 'not fetched' : states[k] === 'missing' && !notGiven(k) ? 'session not available' : ''].filter(Boolean);
      const label = notes.length ? `${step.position} (${notes.join(', ')})` : step.position;
      const list = bySession.get(step.session) ?? bySession.set(step.session, []).get(step.session)!;
      if (!list.includes(label)) list.push(label);
    }
    return [...bySession].map(([id, labels]) => `${labels.join(', ')} in session ${short(id)}`).join('; ');
  };
  let full = 0, partly = 0, none = 0, byFile = 0;
  const body: string[] = [];
  for (const file of record.files) {
    const head = `${file.path} · ${file.operation}`;
    const counts = file.note === 'binary' ? 'binary' : `+${number(file.added)} −${number(file.removed)}`;
    const earlier = file.complete ? '' : ' · earlier changes not recorded';
    if (file.note === 'outside-project') { body.push(`${head} · outside this project, not recorded here`); continue; }
    if (file.note === 'not-watched') { body.push(`${head} · ${counts} · not recorded: excluded from recording`); continue; }
    if (!file.chain.length) { none++; body.push(`${head} · ${counts} · not recorded`); continue; }
    if (!file.pieces) {
      byFile++;
      body.push(`${head} · ${counts} · whole file from ${describe(file.chain)}${earlier}${file.lineGap ? ` · ${file.lineGap}` : ''}`);
      continue;
    }
    body.push(`${head} · ${counts}`);
    for (const piece of file.pieces) {
      const made = piece.steps.length ? describe(piece.steps) : '';
      if (!made) none++; else if (piece.unexplained) partly++; else full++;
      body.push(`${INDENT}${piece.header}  ${[made || 'not recorded', made && piece.unexplained ? `${plural(piece.unexplained, 'line')} not recorded` : '',
        piece.byFile ? 'lined up by file, not by line' : ''].filter(Boolean).join(' · ')}`);
    }
    if (file.restored?.length) body.push(`${INDENT}only put content back or changed line endings, not credited: ${describe(file.restored)}`);
  }
  const pieces = full + partly + none;
  const changed = states.filter(s => s === 'changed').length;
  const notFetched = states.filter((_, k) => unfetched(k)).length, unchecked = states.filter((_, k) => notGiven(k)).length;
  const missing = states.filter((s, k) => s === 'missing' && !unfetched(k) && !notGiven(k)).length;
  const lines = [
    `commit ${commit.sha.slice(0, 12)} · ${commit.subject} · committed ${minute(new Date(commit.committedAt).toISOString())}${version === undefined ? '' : ` · version ${version}`}`,
    `${commit.parent ? `parent ${commit.parent.slice(0, 12)}` : 'first commit'} · ${plural(record.files.length, 'file')} · ${[
      pieces ? `${plural(pieces, 'piece')}: ${number(full)} from recorded steps${partly ? `, ${number(partly)} partly recorded` : ''}${none ? `, ${number(none)} not recorded` : ''}` : '',
      byFile ? `${plural(byFile, 'file')} matched as a whole` : ''].filter(Boolean).join(' · ') || 'nothing matched'}`,
    record.made === 'now' ? (reader.madeHere === false ? 'worked out now from the recordings here; no record of this commit is here'
      : 'worked out now from the recordings; no record was kept when the commit was made')
      : `${record.made === 'later' ? `record kept later, ${minute(record.madeAt)}, because the job after the commit did not finish; it reads the recordings up to the commit's time`
        : `record kept when the commit was made, ${minute(record.madeAt)}`}${changed ? ` · ${plural(changed, 'step')} changed since` : ''}${missing ? ` · ${plural(missing, 'step')} in sessions not available here` : ''}${notFetched ? ` · ${plural(notFetched, 'step')} in teammates' sessions not fetched here (wisdom team fetch brings them)` : ''}${unchecked ? ` · ${unchecked === states.length ? plural(unchecked, 'step') : `${number(unchecked)} of ${plural(states.length, 'step')}`} not checked: their sessions were not given` : ''}`,
    `the commit's own diff: git show ${commit.sha.slice(0, 12)}`,
    '', ...body,
  ];
  if (used.size) {
    lines.push('', 'sessions');
    // In session order: turns, then subagents, then outside; calls by number.
    const rank = (at: string) => {
      const match = /^(t|a)(\d+)(?:\/c(\d+))?$/.exec(at);
      return match ? [match[1] === 't' ? 0 : 1, Number(match[2]), Number(match[3] ?? 0)] : [2, 0, 0];
    };
    const order = (a: string, b: string) => { const [x, y] = [rank(a), rank(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
    for (const [id, positions] of used) {
      const known = record.sessions.find(s => s.id === id);
      const point = known && lastPoint(known);
      lines.push(`${INDENT}${nameOf(id) ?? id}  ${harnessOf(id) ?? known?.harness ?? '?'}  ${[...positions].sort(order).join(', ')}${point ? ` · last point t${point}` : ''}`);
    }
    lines.push(`${INDENT}Everything before a last point is this commit's history: start there and read back.`);
    const [id, [at]] = [...used][0];
    lines.push('', `To read a step, open its position in its session, such as ${JSON.stringify({ capture: nameOf(id) ?? short(id), open: at })}.`);
  }
  if (record.guide) {
    const { guide } = record;
    lines.push('', `guide · written by ${writtenBy(guide)}${guide.by ? ` for ${guide.by} (git name, unverified)` : ''}, ${minute(guide.writtenAt)} · derived, not evidence · ${guide.problems.length
      ? `did not pass Wisdom's check: ${problemSummary(guide.problems)}` : 'Wisdom checked that it covers every item and that its citations exist, not that it is right'}`);
    for (const line of guide.text.replace(/\s+$/, '').split(/\r?\n/)) lines.push(line ? INDENT + line : '');
  } else if (record.guideMissing) lines.push('', `guide · none: ${record.guideMissing}`);
  else if (local && stores && agentWork(record)) {
    lines.push('', `guide · plain, built from the record now, no model · derived, not evidence · not stored; a model guide on request: wisdom guide ${commit.sha.slice(0, 12)} --model`);
    for (const line of plainGuide(record).replace(/\s+$/, '').split(/\r?\n/)) lines.push(line ? INDENT + line : '');
  }
  return lines;
}

// ---------- open ----------

function open(context: Context, position: string, from?: number, filters?: LoadedFilters): string {
  const match = /^(?:(t|a)(\d+)(?:\/c(\d+))?|(outside))$/.exec(position);
  if (!match) throw new Error(`"${position}" is not a position. Use t3 (a turn), t3/c2 (a tool call), a1 (a subagent), a1/c2, or outside.`);
  const next: LedgerRequest = { capture: context.copy?.as ?? context.manifest.captureId, open: position, at: context.version,
    ...(filters?.asked.length ? { filter: filters.asked } : {}) };
  // Filters run only when asked for or switched on; with none, nothing below changes (policy 11.10).
  const filtering = !!filters && (filters.filters.length > 0 || filters.notes.length > 0);
  const filtered = (view: { captureId: string; request: AssembledTurn['request']; items: TurnItem[]; tokens: AssembledTurn['tokens'] }) =>
    filtering ? filterTurn(view, filters!) : { items: view.items, labels: new Map<string, string[]>() };
  const filterLines = filtering ? [...(filters!.filters.length ? [`filters  ${filters!.filters.map(f => f.name).join(', ')} · open ${position} --raw for every item whole`] : []), ...filters!.notes] : [];
  if (match[4]) return respond(renderOutside(context), from, next);
  const s = shape(context);
  const index = Number(match[2]) - 1;
  const call = match[3] === undefined ? undefined : Number(match[3]);
  if (match[1] === 't') {
    const turn = s.turns[index];
    if (!turn) throw new Error(`t${index + 1} does not exist: this session has ${s.turns.length ? `t1–t${s.turns.length}` : 'no turns'} at version ${context.version}.`);
    const view = conversation(context.captures, { captureId: context.manifest.captureId, requestId: turn.id, readVersion: context.version });
    const header = `t${index + 1} · session ${short(context.manifest.captureId)} · version ${context.version} · ${number(view.tokens.total)} tokens`;
    const lines = [header, ...filterLines];
    const { items, labels } = filtered(view);
    // A single call is opened to read its bodies; the turn's input is one glance away.
    if (call === undefined) { block(lines, '', inLabel(turn), inputText(context, turn)); lines.push(''); }
    const body = renderItems(context, s, items, `t${index + 1}`, call, labels);
    if (!body.length) body.push('Nothing else is recorded in this turn yet: no thinking, replies, tool calls or changes.');
    return respond(lines.concat(body, issueLines(view.issues)), from, next);
  }
  const agent = s.agents[index];
  if (!agent) throw new Error(`a${index + 1} does not exist: this session has ${s.agents.length ? `a1–a${s.agents.length}` : 'no subagents'} at version ${context.version}.`);
  const turnId = s.agentTurn.get(agent);
  const turnView = turnId ? filtered(conversation(context.captures, { captureId: context.manifest.captureId, requestId: turnId, readVersion: context.version })) : undefined;
  const subagent = turnView ? findSubagent(turnView.items, agent) : undefined;
  const turnNo = s.turns.findIndex(t => t.id === turnId) + 1;
  if (!subagent) {
    // Not placed under a turn: its records are still listed, in order, so nothing is hidden.
    const lines = [`a${index + 1} · session ${short(context.manifest.captureId)} · version ${context.version} · not linked to a turn`, ''];
    const own = new Set(s.records.filter(r => r.agentId === agent && r.toolCallId).map(r => r.toolCallId));
    for (const r of s.records.filter(r => r.agentId === agent || r.toolCallId && own.has(r.toolCallId))) {
      lines.push(`seq ${r.seq}  ${r.type}  ${r.summary}${r.isError ? ' · failed' : ''}`);
    }
    return respond(lines, from, next);
  }
  const lines = [`a${index + 1} · subagent${subagent.agentType ? ` (${subagent.agentType})` : ''} in t${turnNo} · session ${short(context.manifest.captureId)} · version ${context.version}`, ...filterLines];
  block(lines, '', 'task', subagent.task?.text);
  lines.push('');
  const body = renderItems(context, s, subagent.items, `a${index + 1}`, call, turnView!.labels);
  if (call === undefined && subagent.report) { body.push(''); block(body, '', 'report', subagent.report.text); }
  return respond(lines.concat(body), from, next);
}

/** The turn with the filters' bodies in place, and their labels by item id. */
function filterTurn(view: AssembledTurn, loaded: LoadedFilters): { items: TurnItem[]; labels: Map<string, string[]> } {
  const items = sessionItems(view);
  const { bodies, labels } = applyFilters(items, sessionLinks(items, view.captureId), loaded.filters);
  const put = (list: TurnItem[]): TurnItem[] => list.map((item): TurnItem => {
    const b = bodies.get(item.id);
    if (item.kind === 'text' || item.kind === 'thinking') return b?.text ? { ...item, text: b.text } : item;
    if (item.kind === 'change') return b?.patch ? { ...item, patch: b.patch } : item;
    if (item.kind === 'subagent') return { ...item, subagent: { ...item.subagent, items: put(item.subagent.items) } };
    return { ...item, ...(b?.input ? { input: b.input } : {}), ...(b?.output ? { output: b.output } : {}),
      changes: item.changes.map(change => bodies.get(change.id)?.patch ? { ...change, patch: bodies.get(change.id)!.patch } : change),
      ...(item.subagent ? { subagent: { ...item.subagent, items: put(item.subagent.items) } } : {}) };
  });
  return { items: bodies.size ? put(view.items) : view.items, labels };
}

function findSubagent(items: TurnItem[], agent: string): Subagent | undefined {
  for (const item of items) {
    const subagent = item.kind === 'subagent' ? item.subagent : item.kind === 'tool' ? item.subagent : undefined;
    if (!subagent) continue;
    if (subagent.agentId === agent) return subagent;
    const nested = findSubagent(subagent.items, agent);
    if (nested) return nested;
  }
  return undefined;
}

function issueLines(issues: { id: string; reason: string }[]): string[] {
  return issues.length ? ['', ...issues.map(issue => `unreadable  record ${issue.id}: ${issue.reason}`)] : [];
}

/** Items in recorded order, calls numbered within their scope, all patches together at the end. */
function renderItems(context: Context, s: Shape, items: TurnItem[], scope: string, only?: number, labels = new Map<string, string[]>()): string[] {
  const harness = adapter(context.manifest.harness);
  const recording = context.manifest.status === 'recording';
  const lines: string[] = [];
  const patches: { change: Change; owner?: string }[] = [];
  const tools = items.filter((item): item is Tool => item.kind === 'tool');
  if (only !== undefined && !tools[only - 1]) {
    throw new Error(`${scope}/c${only} does not exist: ${scope} has ${tools.length ? `c1–c${tools.length}` : 'no tool calls'}.`);
  }
  const patchRef = (change: Change, owner?: string) => { patches.push({ change, owner }); return `p${patches.length}`; };
  // A filter's line under what it changed: what it left out, and where the whole item is.
  const labelled = (id: string, indent: string, at: string) => {
    for (const line of labels.get(id) ?? []) lines.push(`${indent}${line}${line.startsWith('filtered by ') ? ` · open ${at} --raw for all` : ''}`);
  };
  for (const item of items) {
    if (only !== undefined && !(item.kind === 'tool' && tools.indexOf(item) === only - 1)) continue;
    if (item.kind === 'text') { block(lines, '', item.source === 'hook' ? 'reply (from hook)' : 'reply', item.text.text); labelled(item.id, '', scope); }
    else if (item.kind === 'thinking') {
      if (item.redacted || !item.text.text) lines.push(`thinking  redacted${item.durationMs ? ` · ${ms(item.durationMs)}` : ''} (it happened; its text was not recorded)`);
      else block(lines, '', `thinking${item.durationMs ? ` · ${ms(item.durationMs)}` : ''}`, item.text.text);
      labelled(item.id, '', scope);
    } else if (item.kind === 'change') {
      lines.push(`change    ${place(item)} · ${patchRef(item)} · not made by a recorded tool call`);
    } else if (item.kind === 'subagent') {
      const n = s.agents.indexOf(item.subagent.agentId) + 1;
      lines.push(`subagent  a${n}${item.subagent.agentType ? ` (${item.subagent.agentType})` : ''} · not linked to a call · open a${n}`);
    } else {
      const c = tools.indexOf(item) + 1;
      const input = parse(item.input?.text);
      const target = relative(context, harness.toolTarget(item.name, input));
      const view = only !== undefined ? 'full' : harness.toolView(item.name);
      const refs = item.changes.map(change => patchRef(change, `c${c}`));
      const step = harness.isScriptStep(item.name);
      const status = step ? 'script step' : item.status === 'ok' ? 'ok' : item.status === 'error' ? 'failed'
        : item.status === 'pending' ? recording ? 'pending' : 'no result recorded' : 'outcome not recorded';
      const child = item.subagent ? s.agents.indexOf(item.subagent.agentId) + 1 : 0;
      lines.push([`c${c}  ${item.name}${target ? ` ${target}` : ''}`, status, ms(item.durationMs),
        item.resultBasis ? 'result from transcript' : '', item.native && !step ? 'seen only in transcript' : '',
        refs.length ? `→ ${refs.join(', ')}` : '', child ? `→ a${child} (open a${child})` : ''].filter(Boolean).join(' · '));
      labelled(item.id, INDENT, `${scope}/c${c}`);
      // The change is the evidence: an edit's input and output repeat it, so they are shown once, as its patch.
      if (view === 'patch' && refs.length && item.status !== 'error') {
        lines.push(`${INDENT}input and output repeat ${refs.join(', ')} · open ${scope}/c${c} to read them`);
        continue;
      }
      block(lines, INDENT, 'input', compact(input, item.input?.text));
      if (view === 'file' && item.status === 'ok' && item.output) {
        lines.push(`${INDENT}output    file content, ${plural(item.output.text.length, 'character')} · open ${scope}/c${c} to read it`);
      } else if (item.output) block(lines, INDENT, 'output', item.output.text);
      else if (item.status !== 'pending') lines.push(`${INDENT}output    none recorded`);
    }
  }
  if (patches.length) lines.push('');
  patches.forEach(({ change, owner }, i) => {
    const stat = diffStat(change.patch?.text);
    const basis = change.attribution === 'observed-during-tool' && owner ? `observed during ${owner}` : change.attribution ?? 'attribution unknown';
    lines.push([`p${i + 1}  ${place(change)}`, change.operation, stat, basis].filter(Boolean).join(' · '));
    labelled(change.id, INDENT, owner ? `${scope}/${owner}` : scope);
    if (change.patch) for (const line of change.patch.text.replace(/\n$/, '').split(/\r?\n/)) {
      if (!/^Index: /.test(line) && !/^=+$/.test(line)) lines.push(INDENT + line);
    } else lines.push(`${INDENT}patch not recorded${change.patchUnavailable ? `: ${change.patchUnavailable}` : ''}`);
  });
  return lines;
}

function renderOutside(context: Context): string[] {
  const records = rows(context, "request_id IS NULL AND type IN ('file_change','tool_started','tool_finished')").filter(r => !r.agentId && !r.internalAgent);
  const lines = [`outside · session ${short(context.manifest.captureId)} · version ${context.version} · recorded with no turn (before the first input, or between turns)`, ''];
  const starts = records.filter(r => r.type === 'tool_started');
  for (const r of starts) {
    const result = records.find(f => f.type === 'tool_finished' && f.toolCallId === r.toolCallId);
    lines.push(`call  ${r.toolName ?? 'tool'} · ${result ? result.isError ? 'failed' : 'ok' : 'no result recorded'} · seq ${r.seq}`);
    block(lines, INDENT, 'input', compact(json(context, r)?.input));
  }
  const changes = records.filter(r => r.type === 'file_change');
  changes.forEach((r, i) => {
    let patch: string | undefined;
    try { patch = context.reader.read(r, 'patch'); } catch (error) { patch = undefined; lines.push(`unreadable  record ${r.id}: ${error}`); }
    lines.push([`p${i + 1}  ${place(r)}`, r.operation, diffStat(patch), r.attribution ?? 'attribution unknown', `seq ${r.seq}`].filter(Boolean).join(' · '));
    if (patch) for (const line of patch.replace(/\n$/, '').split(/\r?\n/)) { if (!/^Index: /.test(line) && !/^=+$/.test(line)) lines.push(INDENT + line); }
    else lines.push(`${INDENT}patch not recorded${r.patchUnavailable ? `: ${r.patchUnavailable}` : ''}`);
  });
  if (!starts.length && !changes.length) lines.push('Nothing was recorded outside a turn.');
  return lines;
}

function parse(text?: string): unknown {
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return text; }
}

/** Short structured input stays on one line; longer input keeps its indented form. */
function compact(value: unknown, original?: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  const line = JSON.stringify(value);
  return line.length <= 200 ? line : original ?? JSON.stringify(value, null, 2);
}

function relative(context: Context, target?: string): string | undefined {
  if (!target) return undefined;
  const rel = path.isAbsolute(target) ? path.relative(context.manifest.workspaceRoot, target) : target;
  return (rel.startsWith('..') ? target : rel).replace(/\\/g, '/');
}

function diffStat(patch?: string): string {
  if (!patch) return '';
  let add = 0, del = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) add++;
    else if (line.startsWith('-') && !line.startsWith('---')) del++;
  }
  return `+${add} −${del}`;
}
