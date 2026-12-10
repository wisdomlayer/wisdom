/** The team's store a repository names in wisdom-team.yaml (`store:`, git by default). */
import type { Policy } from '../gitrefs.js';
import { gitRemote } from './git-remote.js';
import type { TeamRemote } from './types.js';
export * from './types.js';

export function teamRemote(project: string, policy: Policy, remoteName?: string): TeamRemote {
  const store = policy.store ?? 'git';
  if (store !== 'git') throw new Error(`wisdom-team.yaml names store: ${store}, which needs the Wisdom enterprise package. This version keeps the team's data in its git remote (store: git).`);
  return gitRemote(project, remoteName ?? policy.remote ?? 'origin', policy.repoId);
}
