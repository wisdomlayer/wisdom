/** Links between the items of a turn (policy 11.7), each with the basis it stands on. Only what
 * is stored or recorded makes a link; a link whose basis is weak says so, and none is guessed.
 * Nothing here is stored: links are worked out from items when asked for. The default replies
 * do not use them; read filters and later features do.
 *
 *   answers    request → response       the turn the record was placed in (its stored linkBasis)
 *   called     response → toolCall      the same transcript message (`same-message`); else the
 *              request or subagent → toolCall, only by being in its turn (`in-turn`)
 *   changed    toolCall → change        the change's attribution (`observed-during-tool`, …)
 *   produced   request → change         the chain's weakest basis: the change's attribution
 *   committed  change → commit          a commit record's step with the same session and
 *                                       before/after file hashes (`file-hash`)
 */
import type { Item } from './session.js';

export type LinkKind = 'answers' | 'called' | 'changed' | 'produced' | 'committed';
export interface Link { from: string; to: string; kind: LinkKind; basis: string }

/** What a commit record says, as far as links need it: the steps it cites. */
export interface CommittedSteps {
  sha: string;
  steps: { session: string; before: string | null; after: string | null }[];
}

export function sessionLinks(items: Item[], session?: string, commits: CommittedSteps[] = []): Link[] {
  const links: Link[] = [];
  const request = items.find(item => item.kind === 'request');
  const subagents = new Map(items.flatMap(item => item.kind === 'subagent' ? [[item.subagentId, item.id] as const] : []));
  const owner = (agentId?: string) => agentId ? subagents.get(agentId) : request?.id;
  const record = (id: string) => id.replace(/:\d+$/, '');
  const responses = items.filter(item => item.kind === 'response');
  const calls = new Map<string, string>();
  for (const item of items) {
    if (item.kind === 'response' && request && !item.agentId) {
      links.push({ from: request.id, to: item.id, kind: 'answers', basis: item.basis ?? (item.source === 'hook' ? 'reported-by-hook' : 'in-turn') });
    } else if (item.kind === 'toolCall') {
      calls.set(item.toolCallId, item.id);
      const said = item.native ? responses.find(r => record(r.id) === record(item.id) && r.agentId === item.agentId) : undefined;
      const from = said?.id ?? owner(item.agentId);
      if (from) links.push({ from, to: item.id, kind: 'called', basis: said ? 'same-message' : 'in-turn' });
    } else if (item.kind === 'change') {
      const basis = item.attribution ?? 'unknown';
      const call = item.toolCallId ? calls.get(item.toolCallId) : undefined;
      if (call) links.push({ from: call, to: item.id, kind: 'changed', basis });
      if (request) links.push({ from: request.id, to: item.id, kind: 'produced', basis });
      // A change with no hashes recorded cannot be matched to a step.
      if (session && (item.before !== undefined || item.after !== undefined)) {
        for (const commit of commits) {
          if (commit.steps.some(step => step.session === session && step.before === (item.before ?? null) && step.after === (item.after ?? null))) {
            links.push({ from: item.id, to: commit.sha, kind: 'committed', basis: 'file-hash' });
          }
        }
      }
    }
  }
  return links;
}
