/** Run filters over a turn's items, in the order named. Each filter sees what the one before it
 * left. A filter that throws, or returns something that is not the same item with bodies, leaves
 * the item as it was and says so: a filter can make a reply shorter, never wrong. */
import type { Body } from '../read/turn.js';
import type { Item } from '../session-model/session.js';
import type { Link } from '../session-model/links.js';
import type { Filter } from './types.js';

export const BODIES = ['text', 'input', 'output', 'patch'] as const;
export type Bodies = Partial<Record<typeof BODIES[number], Body>>;

export interface Filtered {
  /** By item id: the bodies to show instead. */
  bodies: Map<string, Bodies>;
  /** By item id: one line per filter that changed or failed on it, without the position. */
  labels: Map<string, string[]>;
}

/** What a filter is given cannot be edited in place: that would change the reply with no label. The
 * attempt fails, and says so, like any other mistake in a filter. */
function fixed(item: Item): Item {
  const copy = { ...item } as unknown as Record<string, unknown>;
  for (const key of BODIES) if (isBody(copy[key])) copy[key] = Object.freeze({ ...copy[key] });
  return Object.freeze(copy) as unknown as Item;
}

const isBody = (value: unknown): value is Body => !!value && typeof value === 'object' && typeof (value as Body).text === 'string';

export function applyFilters(items: Item[], links: Link[], filters: Filter[]): Filtered {
  const bodies = new Map<string, Bodies>(), labels = new Map<string, string[]>();
  const label = (id: string, line: string) => labels.set(id, [...labels.get(id) ?? [], line]);
  const current = items.map(fixed);
  for (const filter of filters) {
    current.forEach((item, i) => {
      let result: { item: Item; left: string };
      try {
        if (!filter.applies(item)) return;
        result = filter.filter(item, { items: current, links });
        if (!result || typeof result.left !== 'string' || result.item?.id !== item.id || result.item.kind !== item.kind) throw new Error('it did not return the same item');
      } catch (error) {
        label(item.id, `filter ${filter.name} failed: ${error instanceof Error ? error.message : String(error)}; showing it whole`);
        return;
      }
      if (!result.left) return;
      const changed: Bodies = {};
      for (const key of BODIES) {
        const value = (result.item as unknown as Record<string, unknown>)[key];
        if (value !== undefined && value !== (item as unknown as Record<string, unknown>)[key]) {
          if (!isBody(value)) { label(item.id, `filter ${filter.name} failed: its ${key} is not text; showing it whole`); return; }
          changed[key] = value;
        }
      }
      current[i] = fixed({ ...item, ...changed } as Item);
      bodies.set(item.id, { ...bodies.get(item.id), ...changed });
      label(item.id, `filtered by ${filter.name}: ${result.left}`);
    });
  }
  return { bodies, labels };
}
