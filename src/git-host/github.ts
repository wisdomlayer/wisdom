import { gitText } from '../team/gitrefs.js';

/** The one place Wisdom asks GitHub anything: which pull request made a commit on the default
 * branch, and which commits that pull request had (`wisdom team relink`, in the CI job after a
 * merge, where no git hook on anyone's machine saw GitHub squash or rebase the work); and, for
 * the Commits build in CI, each pull request's title, state, branch and author, the open ones,
 * and the GitHub username behind each of their commits (usernames only, policy: never an email
 * in what is shown). Read-only but for one write: the check run `wisdom team check` posts on a pull
 * request (postCheckRun). Besides, for the deployment and the Wisdom server: whether the repository
 * is public (isPublicRepository), and whether a person may read it (mayRead, policy 11.12). Another
 * forge (GitLab) would be another module with the same questions, behind git-host/index.ts.
 *
 * Where: GITHUB_API_URL (GitHub Enterprise, or a test's stand-in), else api.github.com.
 * Which repository: GITHUB_REPOSITORY (set in GitHub Actions), else the remote's URL.
 * Token: GITHUB_TOKEN or GH_TOKEN; a public repository answers without one, rate limited.
 */

export interface PullRequest {
  number: number;
  merged: boolean;
  /** The commit GitHub made when merging (the squash commit, or the last commit of a rebase merge). */
  mergeCommit?: string;
  /** Where its commits were pushed from, when that is not this repository (a fork). */
  fork?: { fullName: string; cloneUrl: string };
}

/** A pull request as the Commits dashboard shows it. */
export interface PullDetail {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  /** The GitHub username that opened it. */
  author: string;
  /** Its head branch's name, and whether that branch is in a fork. */
  branch: string; fork: boolean;
  mergedAt?: string;
  /** When it last changed, and when it was closed (merged or not). */
  updatedAt?: string;
  closedAt?: string;
}

/** An issue a pull request is linked to: "Closes #119" in it, or linked by hand on GitHub. */
export interface IssueRef { number: number; title: string; state: 'open' | 'closed' }

/** Who made one of a pull request's commits on GitHub: the username, and the email git has for
 * it (used only to put a username on the same person's other commits, never shown). */
export interface PullAuthor { sha: string; login?: string; email?: string }

export interface GitHubApi {
  repository: string;
  /** The pull requests GitHub associates with a commit (merged into the default branch). */
  pullsForCommit(sha: string): Promise<PullRequest[]>;
  /** A pull request's commits, oldest first (GitHub lists at most 250). */
  pullCommits(number: number): Promise<string[]>;
  /** A pull request's commits with who made them on GitHub, oldest first (at most 250). */
  pullAuthors(number: number): Promise<PullAuthor[]>;
  pull(number: number): Promise<PullDetail>;
  /** The open pull requests, newest first (at most 300). */
  openPulls(): Promise<PullDetail[]>;
  /** Pull requests closed (merged or not) since this time, most recently updated first (at most 300). */
  closedPulls(since: string): Promise<PullDetail[]>;
  /** The issues each pull request is linked to, in this repository (GitHub's GraphQL API, the only one
   * that knows them). Needs a token that may read pull requests and issues. */
  linkedIssues(numbers: number[]): Promise<Map<number, IssueRef[]>>;
  /** Whether anyone may read the repository without signing in; false when GitHub will not say. */
  isPublic(): Promise<boolean>;
  /** Whether the person this token belongs to may read the repository (policy 11.12), or unknown
   * when GitHub cannot be asked. */
  canRead(token: string): Promise<'yes' | 'no' | 'unknown'>;
}

function detail(pull: any, repository: string): PullDetail {
  const headRepo = pull.head?.repo?.full_name;
  return { number: Number(pull.number), title: String(pull.title ?? ''), state: pull.merged_at ? 'merged' : pull.state === 'open' ? 'open' : 'closed',
    author: String(pull.user?.login ?? ''), branch: String(pull.head?.ref ?? ''), fork: !!headRepo && headRepo !== repository,
    ...(pull.merged_at ? { mergedAt: String(pull.merged_at) } : {}), ...(pull.updated_at ? { updatedAt: String(pull.updated_at) } : {}),
    ...(pull.closed_at ? { closedAt: String(pull.closed_at) } : {}) };
}

/** GitHub's GraphQL address beside a REST one: api.github.com/graphql, or Enterprise's /api/graphql for /api/v3. */
export const graphqlUrl = (rest: string) => /\/api\/v3$/.test(rest) ? rest.replace(/\/api\/v3$/, '/api/graphql') : `${rest}/graphql`;

/** owner/name from a GitHub remote URL (https, ssh, or git@host:owner/name). */
export function repositoryFromUrl(url: string): string | undefined {
  const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export function githubApi(cwd: string, remote: string, env: NodeJS.ProcessEnv = process.env): GitHubApi | undefined {
  let repository = env.GITHUB_REPOSITORY;
  if (!repository) {
    try { repository = repositoryFromUrl(gitText(cwd, ['remote', 'get-url', remote])); } catch { repository = undefined; }
  }
  if (!repository || !/^[^/\s]+\/[^/\s]+$/.test(repository)) return undefined;
  const base = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const get = async (route: string): Promise<any> => {
    const response = await fetch(`${base}/repos/${repository}${route}`, {
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wisdom-relink',
        ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${route}${response.status === 401 || response.status === 403 || response.status === 404 ? ' (is GITHUB_TOKEN set, with pull-requests: read?)' : ''}`);
    return response.json();
  };
  return {
    repository,
    async pullsForCommit(sha) {
      const pulls = await get(`/commits/${sha}/pulls`) as any[];
      return pulls.map(pull => {
        const head = pull.head?.repo;
        const fork = head && head.full_name && head.full_name !== repository ? { fullName: String(head.full_name), cloneUrl: String(head.clone_url) } : undefined;
        return { number: Number(pull.number), merged: !!pull.merged_at, ...(pull.merge_commit_sha ? { mergeCommit: String(pull.merge_commit_sha) } : {}), ...(fork ? { fork } : {}) };
      });
    },
    async pullCommits(number) {
      return (await this.pullAuthors(number)).map(commit => commit.sha);
    },
    async pullAuthors(number) {
      const found: PullAuthor[] = [];
      for (let page = 1; page <= 3; page++) {
        const commits = await get(`/pulls/${number}/commits?per_page=100&page=${page}`) as any[];
        found.push(...commits.map(commit => ({ sha: String(commit.sha), ...(commit.author?.login ? { login: String(commit.author.login) } : {}),
          ...(commit.commit?.author?.email ? { email: String(commit.commit.author.email) } : {}) })));
        if (commits.length < 100) break;
      }
      return found;
    },
    async pull(number) {
      return detail(await get(`/pulls/${number}`), repository);
    },
    async openPulls() {
      const found: PullDetail[] = [];
      for (let page = 1; page <= 3; page++) {
        const pulls = await get(`/pulls?state=open&per_page=100&page=${page}`) as any[];
        found.push(...pulls.map(pull => detail(pull, repository)));
        if (pulls.length < 100) break;
      }
      return found;
    },
    async closedPulls(since) {
      const found: PullDetail[] = [];
      for (let page = 1; page <= 3; page++) {
        const pulls = await get(`/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`) as any[];
        const recent = pulls.filter(pull => String(pull.updated_at ?? '') >= since);
        found.push(...recent.map(pull => detail(pull, repository)).filter(pull => (pull.closedAt ?? '') >= since));
        // Most recently updated first: once one is older, the rest are too.
        if (pulls.length < 100 || recent.length < pulls.length) break;
      }
      return found;
    },
    async linkedIssues(numbers) {
      const found = new Map<number, IssueRef[]>();
      const [owner, name] = repository.split('/');
      // One question for up to 50 pull requests, each under its own alias.
      for (let start = 0; start < numbers.length; start += 50) {
        const some = numbers.slice(start, start + 50);
        const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${some.map(n =>
          `p${n}: pullRequest(number: ${n}) { closingIssuesReferences(first: 20) { nodes { number title state repository { nameWithOwner } } } }`).join(' ')} } }`;
        const response = await fetch(graphqlUrl(base), { method: 'POST', body: JSON.stringify({ query, variables: { owner, name } }),
          headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'wisdom-relink', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
        if (!response.ok) throw new Error(`GitHub answered ${response.status} for linked issues${response.status === 401 || response.status === 403 ? ' (is GITHUB_TOKEN set, with issues: read?)' : ''}`);
        const body = await response.json() as { data?: { repository?: Record<string, { closingIssuesReferences?: { nodes?: any[] } } | null> }; errors?: { message: string }[] };
        if (!body.data?.repository) throw new Error(`GitHub did not answer for linked issues: ${body.errors?.map(e => e.message).join('; ') || 'no data'}`);
        for (const n of some) {
          const nodes = body.data.repository[`p${n}`]?.closingIssuesReferences?.nodes ?? [];
          found.set(n, nodes.filter(issue => !issue.repository?.nameWithOwner || issue.repository.nameWithOwner.toLowerCase() === repository.toLowerCase())
            .map(issue => ({ number: Number(issue.number), title: String(issue.title ?? ''), state: issue.state === 'OPEN' ? 'open' : 'closed' })));
        }
      }
      return found;
    },
    isPublic: () => isPublicRepository(repository!, fetch, base),
    canRead: token => mayRead(fetch, base, repository!, token),
  };
}

const API = 'https://api.github.com';

/** Whether anyone may read the repository without signing in: GitHub says so to an anonymous
 * question; anything else (private, unknown, GitHub down) is false. */
export async function isPublicRepository(repository: string, ask: typeof fetch = fetch, api = API): Promise<boolean> {
  try { const answer = await ask(`${api}/repos/${repository}`, { headers: { 'User-Agent': 'wisdom-commits' } }); return answer.status === 200 && (await answer.json()).private === false; }
  catch { return false; }
}

/** Whether this token's person may read the repository: GitHub's own answer, or unknown. The same
 * rule as the deployed gate's own copy (visualizer/gate.ts, which cannot import this file); a test
 * keeps the two giving the same verdict. */
export async function mayRead(ask: typeof fetch, api: string, repo: string, token: string): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const response = await ask(`${api}/repos/${repo}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'wisdom-commits' } });
    if (response.status === 200) { const body = await response.json() as { permissions?: { pull?: boolean } }; return body.permissions?.pull === true ? 'yes' : 'no'; }
    // 401: the token is no longer good; 403/404: GitHub will not show this person the repository.
    if (response.status === 401 || response.status === 403 || response.status === 404) return 'no';
    return 'unknown';
  } catch { return 'unknown'; }
}

/** What `wisdom team check` reports on a pull request (GitHub's check run): a title, a summary and
 * text in Markdown, and where Details leads. */
export interface CheckRun { name: string; headSha: string; ok: boolean; title: string; summary: string; text?: string; detailsUrl?: string }

/** Post a check run on a commit (the only thing Wisdom ever writes through GitHub's API). Needs
 * a token with `checks: write`; a fork's pull request gets a read-only one, and is refused. */
export async function postCheckRun(cwd: string, remote: string, run: CheckRun, env: NodeJS.ProcessEnv = process.env): Promise<{ url?: string }> {
  let repository = env.GITHUB_REPOSITORY;
  if (!repository) {
    try { repository = repositoryFromUrl(gitText(cwd, ['remote', 'get-url', remote])); } catch { repository = undefined; }
  }
  if (!repository) throw new Error(`${remote} is not a GitHub repository, and GITHUB_REPOSITORY is not set`);
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!token) throw new Error('no GITHUB_TOKEN to post with');
  const base = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  // GitHub's limits on a check run's output.
  const cut = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 40)}\n\n… cut at GitHub's limit; the job log has all of it.` : text;
  const response = await fetch(`${base}/repos/${repository}/check-runs`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'wisdom-check', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: run.name, head_sha: run.headSha, status: 'completed', conclusion: run.ok ? 'success' : 'failure',
      ...(run.detailsUrl ? { details_url: run.detailsUrl } : {}),
      output: { title: cut(run.title, 255), summary: cut(run.summary, 65_000), ...(run.text ? { text: cut(run.text, 65_000) } : {}) },
    }),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}${response.status === 403 ? ' (a pull request from a fork gets a read-only token; otherwise give the job checks: write)' : ''}`);
  const body = await response.json() as { html_url?: string };
  return body.html_url ? { url: body.html_url } : {};
}
