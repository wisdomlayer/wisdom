/** The session model (policy 11.7): one turn as a flat list of items of fixed kinds, each naming
 * what it hangs on by id, so links (links.ts) and read filters can work on plain objects.
 *
 * It is a view of the assembled turn (read/conversation.ts), the same items in the same order:
 * `text` is `response`, `tool` is `toolCall`; `thinking`, `change` and `subagent` keep their
 * names; the turn's prompt is `request` and its tokens are `usage`. A tool's changes and the
 * subagent it started follow it, a subagent's items follow the subagent. Nothing is read again
 * and nothing is inferred: the default replies still render the assembled turn itself, so this
 * view can never change them. `internal` and `gap` are named for the session level (records
 * the turn leaves out); no turn yields them.
 *
 * Type imports only: the browser apps may import this. */
import type { Body, Change, Subagent, TurnItem } from '../read/turn.js';

export type Kind = 'request' | 'response' | 'thinking' | 'toolCall' | 'change' | 'subagent' | 'internal' | 'gap' | 'usage';

/** Which agent an item belongs to: absent for the main agent. */
interface Placed { id: string; at: string; agentId?: string }
/** How a record was tied to its turn, as stored (`linkBasis`). */
export type LinkBasis = 'recorded-parent' | 'recorded-turn' | 'observed-input-window';

export type Item =
  | Placed & { kind: 'request'; text: Body; images?: number }
  | Placed & { kind: 'response'; text: Body; source: 'transcript' | 'hook'; basis?: LinkBasis }
  | Placed & { kind: 'thinking'; text: Body; redacted?: boolean; durationMs?: number }
  | Placed & { kind: 'toolCall'; toolCallId: string; name: string; input?: Body; output?: Body;
      status: 'ok' | 'error' | 'recorded' | 'pending'; resultBasis?: string; durationMs?: number; native?: true; basis?: LinkBasis }
  | Placed & { kind: 'change'; toolCallId?: string; path?: string; operation?: string; attribution?: string; worktree?: string; branch?: string;
      patch?: Body; patchUnavailable?: string; before?: string | null; after?: string | null }
  | Placed & { kind: 'subagent'; subagentId: string; agentType?: string; task?: Body; report?: Body; toolCallId?: string }
  | Placed & { kind: 'internal'; text?: Body }
  | Placed & { kind: 'gap'; reason: string }
  | Placed & { kind: 'usage'; calls: number; input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number;
      total: number; costUsd: number | null; costEstimated?: true };

/** The parts of an assembled turn this view reads (conversation()'s result). */
export interface AssembledTurn {
  captureId: string;
  request: { id: string; at: string; text: Body; images?: number };
  items: TurnItem[];
  tokens: Omit<Extract<Item, { kind: 'usage' }>, keyof Placed | 'kind'>;
}

/** Stored fields of one ledger record the assembled turn does not carry. */
export interface RecordFacts { linkBasis?: LinkBasis; beforeHash?: string | null; afterHash?: string | null }

/** The turn as items. `facts` adds stored fields by record id (a transcript block's item id is
 * `<record id>:<index>`); without it those fields are absent, never guessed. */
export function sessionItems(turn: AssembledTurn, facts: (recordId: string) => RecordFacts | undefined = () => undefined): Item[] {
  const out: Item[] = [];
  const recordOf = (id: string) => facts(id.replace(/:\d+$/, ''));
  const basis = (id: string) => { const b = recordOf(id)?.linkBasis; return b ? { basis: b } : {}; };
  const placed = (item: { id: string; at: string }, agentId?: string): Placed => ({ id: item.id, at: item.at, ...(agentId ? { agentId } : {}) });
  const change = (c: Change, agentId?: string, toolCallId?: string) => {
    const f = facts(c.id);
    const { kind: _, id: __, at: ___, ...rest } = c;
    out.push({ ...placed(c, agentId), kind: 'change', ...(toolCallId ? { toolCallId } : {}), ...rest,
      ...(f && 'beforeHash' in f ? { before: f.beforeHash ?? null } : {}), ...(f && 'afterHash' in f ? { after: f.afterHash ?? null } : {}) });
  };
  const subagent = (s: Subagent, at: string, id: string, toolCallId?: string) => {
    out.push({ id, at, kind: 'subagent', subagentId: s.agentId, agentType: s.agentType, task: s.task, report: s.report, ...(toolCallId ? { toolCallId } : {}) });
    walk(s.items, s.agentId);
  };
  const walk = (items: TurnItem[], agentId?: string) => {
    for (const item of items) {
      if (item.kind === 'text') out.push({ ...placed(item, agentId), kind: 'response', text: item.text, source: item.source, ...basis(item.id) });
      else if (item.kind === 'thinking') { const { kind: _, ...rest } = item; out.push({ ...rest, ...placed(item, agentId), kind: 'thinking' }); }
      else if (item.kind === 'tool') {
        const { kind: _, changes, subagent: started, agentId: own, ...rest } = item;
        out.push({ ...rest, ...placed(item, own ?? agentId), kind: 'toolCall', ...basis(item.id) });
        for (const c of changes) change(c, own ?? agentId, item.toolCallId);
        if (started) subagent(started, item.at, `agent:${started.agentId}`, item.toolCallId);
      } else if (item.kind === 'change') change(item, agentId);
      else subagent(item.subagent, item.at, item.id);
    }
  };
  out.push({ id: turn.request.id, at: turn.request.at, kind: 'request', text: turn.request.text, ...(turn.request.images ? { images: turn.request.images } : {}) });
  walk(turn.items);
  out.push({ id: `${turn.request.id}:usage`, at: out.at(-1)!.at, kind: 'usage', ...turn.tokens });
  return out;
}
