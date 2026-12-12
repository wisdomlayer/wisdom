/** The team's store a repository names in wisdom-team.yaml (`store:`, git by default). Another
 * store is added by name (registerStore), or found in the Wisdom enterprise package
 * (`@wisdomlayer/enterprise`'s `stores`) when the team file names one this process has not got:
 * a git hook, a team command and the CI check each run in their own process, so each looks there
 * itself (policy 11.11). `store: git` loads nothing. */
import type { Policy } from '../gitrefs.js';
import { commitData } from '../../commit-data/index.js';
import { gitRemote } from './git-remote.js';
import { SendFailed, StoreMissing, type TeamRemote } from './types.js';
export * from './types.js';

/** What Wisdom hands a store it did not build, so the store needs none of Wisdom's own files:
 * this clone's commit data (to read a version it sends, and keep one it brings) and the error a
 * refused send throws. */
export interface StoreKit { commitData: typeof commitData; SendFailed: typeof SendFailed }
const KIT: StoreKit = { commitData, SendFailed };

/** Makes the store for one repository; `remoteName` is what --remote named, if anything. */
export type StoreMaker = (project: string, policy: Policy, remoteName: string | undefined, kit: StoreKit) => TeamRemote;

export const ENTERPRISE = '@wisdomlayer/enterprise';

const stores = new Map<string, StoreMaker>([
  ['git', (project, policy, remoteName) => gitRemote(project, remoteName ?? policy.remote ?? 'origin', policy.repoId)],
]);

/** Add a store by name. git is Wisdom's own and is never replaced. */
export function registerStore(name: string, make: StoreMaker): void {
  if (name === 'git') throw new Error('The git store is built in and cannot be replaced.');
  stores.set(name, make);
}

type Offer = { stores: Map<string, StoreMaker> } | { error: string } | undefined;

/** What the enterprise package offers, loaded once per process and only when a team file names a
 * store this process has not got: its stores by name, or why it could not be loaded (undefined:
 * not installed). A store it calls git is ignored: git is Wisdom's own. */
let offered: Promise<Offer> | undefined;

function enterprise(): Promise<Offer> {
  offered ??= import(ENTERPRISE).then(pkg => {
    const found = new Map<string, StoreMaker>();
    for (const [name, make] of Object.entries<unknown>(pkg?.stores ?? {})) if (name !== 'git' && typeof make === 'function') found.set(name, make as StoreMaker);
    return { stores: found };
  }, (error: any) => error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message ?? '').includes(ENTERPRISE)
    ? undefined : { error: `${ENTERPRISE} could not be loaded: ${String(error?.message ?? error).split('\n')[0]}` });
  return offered;
}

const notInstalled = (store: string) => `wisdom-team.yaml names store: ${store}, which needs the Wisdom enterprise package. This version keeps the team's data in its git remote (store: git).`;
const notOffered = (store: string, offers: Map<string, StoreMaker>) =>
  `wisdom-team.yaml names store: ${store}, which the installed Wisdom enterprise package does not have (it has: ${[...offers.keys()].join(', ') || 'no stores'}).`;

/** The maker of a store a team file names, or why there is none. */
async function maker(store: string): Promise<{ make: StoreMaker; from: string } | { missing: StoreMissing }> {
  const here = stores.get(store);
  if (here) return { make: here, from: store === 'git' ? 'built in' : 'registered' };
  const pkg = await enterprise();
  if (!pkg) return { missing: new StoreMissing(notInstalled(store), 'not-installed') };
  if ('error' in pkg) return { missing: new StoreMissing(pkg.error, 'broken') };
  const make = pkg.stores.get(store);
  return make ? { make, from: ENTERPRISE } : { missing: new StoreMissing(notOffered(store, pkg.stores), 'not-offered') };
}

/** Where the store a team file names comes from, without making it (wisdom doctor). */
export async function findStore(store: string): Promise<{ from: string } | { missing: StoreMissing }> {
  const found = await maker(store);
  return 'missing' in found ? found : { from: found.from };
}

export async function teamRemote(project: string, policy: Policy, remoteName?: string): Promise<TeamRemote> {
  const found = await maker(policy.store ?? 'git');
  if ('missing' in found) throw found.missing;
  return found.make(project, policy, remoteName, KIT);
}
