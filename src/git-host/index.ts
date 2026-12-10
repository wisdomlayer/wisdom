/** The git host: every question Wisdom asks the service that hosts the repository (pull requests
 * and their commits, linked issues, whether the repository is public, whether a person may read it)
 * and its one write, the check run. Never git itself: questions about the code ask git directly
 * (policy 11.5). GitHub is the only host (github.ts); when a second one comes, GitHost becomes the
 * interface each host implements and gitHost chooses between them (policy 11.6). */
import { githubApi, type GitHubApi } from './github.js';

export type GitHost = GitHubApi;
export { isPublicRepository, mayRead, postCheckRun, repositoryFromUrl } from './github.js';
export type { CheckRun, IssueRef, PullAuthor, PullDetail, PullRequest } from './github.js';

/** The host of this checkout's remote (or the CI job's repository), or undefined when it is not one Wisdom knows. */
export function gitHost(cwd: string, remote: string, env: NodeJS.ProcessEnv = process.env): GitHost | undefined {
  return githubApi(cwd, remote, env);
}
