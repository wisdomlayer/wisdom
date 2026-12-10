/** The team's store a repository names in wisdom-team.yaml (`store:`, git by default). Another
 * store is added by name (registerStore): the Wisdom enterprise package's, or a test's. */
import type { Policy } from '../gitrefs.js';
import { gitRemote } from './git-remote.js';
import type { TeamRemote } from './types.js';
export * from './types.js';

/** Makes the store for one repository; `remoteName` is what --remote named, if anything. */
export type StoreMaker = (project: string, policy: Policy, remoteName?: string) => TeamRemote;

const stores = new Map<string, StoreMaker>([
  ['git', (project, policy, remoteName) => gitRemote(project, remoteName ?? policy.remote ?? 'origin', policy.repoId)],
]);

/** Add a store by name. git is Wisdom's own and is never replaced. */
export function registerStore(name: string, make: StoreMaker): void {
  if (name === 'git') throw new Error('The git store is built in and cannot be replaced.');
  stores.set(name, make);
}

export function teamRemote(project: string, policy: Policy, remoteName?: string): TeamRemote {
  const store = policy.store ?? 'git';
  const make = stores.get(store);
  if (!make) throw new Error(`wisdom-team.yaml names store: ${store}, which needs the Wisdom enterprise package. This version keeps the team's data in its git remote (store: git).`);
  return make(project, policy, remoteName);
}
