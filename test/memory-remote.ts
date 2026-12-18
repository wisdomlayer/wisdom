/** A team store that is not git, for the proof (policy 11.9, step 6): the shape the Wisdom server
 * is planned with. Immutable objects by name, and one pointer per item that moves only forward
 * (compare and swap): a send whose version does not build on the one there is refused, as git
 * refuses a push that is not a fast-forward. Versions travel through the repositories' own
 * `objects`/`receive`, so a version received is the same version, and settling works unchanged. */
import { commitData } from '../src/commit-data/index.js';
import type { Kind, Scope, StoredObject } from '../src/commit-data/store.js';
import { SendFailed, type TeamIndex, type TeamItem, type TeamKind, type TeamRemote, type Versioned } from '../src/team/team-store/index.js';

const HERE: Record<TeamKind, [Kind, Scope]> = { record: ['records', 'team'], link: ['links', 'team'], session: ['sessions', 'team'], deleted: ['deletions', 'own'] };
const key = ({ kind, id }: TeamItem) => `${kind}:${id}`;

/** The team's data, shared by every clone's remote in one test. */
export class MemoryTeam {
  readonly objects = new Map<string, StoredObject>();
  /** The objects each version is made of. */
  readonly made = new Map<string, string[]>();
  readonly items = new Map<string, string>();
  sends = 0;

  descends(older: string, newer: string): boolean {
    const todo = [newer], seen = new Set<string>();
    for (let at = todo.pop(); at; at = todo.pop()) {
      if (at === older) return true;
      if (seen.has(at)) continue;
      seen.add(at);
      todo.push(...this.objects.get(at)?.parents ?? []);
    }
    return false;
  }
}

function indexOf(items: Map<string, string>): TeamIndex {
  const copy = new Map(items);
  return {
    get: item => copy.get(key(item)),
    has: item => copy.has(key(item)),
    ids: kind => [...copy.keys()].filter(k => k.startsWith(`${kind}:`)).map(k => k.slice(kind.length + 1)).sort(),
    size: copy.size,
  };
}

export function memoryRemote(team: MemoryTeam, project: string, name = 'memory'): TeamRemote {
  const local = () => commitData(project).store;
  const bring = async (index: TeamIndex, items: TeamItem[]) => {
    const store = local();
    let count = 0;
    for (const item of new Map(items.map(item => [key(item), item])).values()) {
      const version = index.get(item);
      const [kind, scope] = HERE[item.kind];
      if (!version || store.version(kind, scope, item.id) === version) continue;
      store.receive(team.made.get(version)!.map(name => team.objects.get(name)!));
      store.set(kind, scope, item.id, version);
      count++;
    }
    return count;
  };
  return {
    name,
    async index() { return indexOf(team.items); },
    bring,
    async bringAll(index, kinds) { await bring(index, kinds.flatMap(kind => index.ids(kind).map(id => ({ kind, id })))); },
    async send(put: Versioned[], remove: TeamItem[] = []) {
      team.sends++;
      const store = local();
      // All or nothing: every pointer is checked before any moves.
      for (const item of put) {
        const there = team.items.get(key(item));
        if (there && there !== item.version) {
          const objects = store.objects([item.version]);
          for (const object of objects) if (!team.objects.has(object.name)) team.objects.set(object.name, object);
          if (!team.descends(there, item.version)) throw new SendFailed(`rejected ${key(item)}: it does not build on the team's version`);
        }
      }
      for (const item of put) {
        const objects = store.objects([item.version]);
        for (const object of objects) if (!team.objects.has(object.name)) team.objects.set(object.name, object);
        team.made.set(item.version, objects.map(object => object.name));
        team.items.set(key(item), item.version);
      }
      for (const item of remove) team.items.delete(key(item));
    },
  };
}
