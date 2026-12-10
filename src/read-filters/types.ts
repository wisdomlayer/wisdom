/** A read filter (policy 11.8): one file that makes an item cheaper to read for an agent, for
 * example a test run's output with its passing lines left out. A filter never runs unless it is
 * asked for (`open … --filter <name>`) or the team file switches it on. Every item it changes
 * says so in the reply, with what it left out and how to read the item whole (`--raw`). A filter
 * that fails leaves its item whole. With no filter, every reply is exactly the default.
 *
 * A filter may change only an item's bodies: a reply or thinking's `text`, a tool call's `input`
 * and `output`, a change's `patch`. Anything else it returns is ignored. */
import type { Item } from '../session-model/session.js';
import type { Link } from '../session-model/links.js';

export interface Filter {
  /** Lowercase words joined by hyphens, as typed after --filter. */
  name: string;
  /** Whether this filter has anything to do with the item. */
  applies(item: Item): boolean;
  /** The item to show instead, and what was left out, in words ("212 passing test lines").
   * An empty `left` means nothing was left out: the item is shown as it was, unlabelled. */
  filter(item: Item, context: { items: Item[]; links: Link[] }): { item: Item; left: string };
}

export const FILTER_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
