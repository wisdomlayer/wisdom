'use client';

import { useEffect, useSyncExternalStore } from 'react';
import type { LiveAnswer, LiveCheck, LivePull, PullSummary } from '@contract';

/**
 * The pull requests as GitHub says they are now (design policy 5.40); their records and sessions
 * still come from the build. Behind the sign-in the gate asks GitHub as the reader (`/live/pulls`,
 * their token never reaches this page), every 30 s while a page that shows them is open. A public
 * page has no gate: this page asks GitHub itself, anonymously, when it first shows them and on
 * Refresh only, never on a timer (GitHub allows 60 anonymous requests an hour).
 */
export const LIVE_EVERY_MS = 30_000;
/** On a public page: the open pull requests whose checks are read, most recently updated first (two requests each). */
export const ANONYMOUS_CHECKS = 8;

export interface LiveState { answer?: LiveAnswer; reading: boolean; via?: 'gate' | 'anonymous' }

let state: LiveState = { reading: false };
let repository: string | undefined;
let via: 'gate' | 'anonymous' | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let active = 0;
const listeners = new Set<() => void>();
const set = (next: Partial<LiveState>) => { state = { ...state, ...next }; listeners.forEach(listener => listener()); };

async function read(): Promise<void> {
  if (state.reading) return;
  set({ reading: true });
  let answer: LiveAnswer | undefined;
  if (via !== 'anonymous') {
    // The gate answers JSON; a public page's host has no such address, so this page asks GitHub itself.
    try {
      const response = await fetch('/live/pulls', { cache: 'no-store', credentials: 'same-origin' });
      if (response.ok && (response.headers.get('content-type') ?? '').includes('json')) { answer = await response.json() as LiveAnswer; via = 'gate'; }
      else if (response.status === 401 || response.status === 403 || response.status === 503) { answer = { unavailable: 'unreachable' }; via = 'gate'; }
      else via = 'anonymous';
    } catch { via = 'anonymous'; }
  }
  if (via === 'anonymous') answer = repository ? await anonymous(repository) : { unavailable: 'not-found' };
  set({ answer, reading: false, via });
  schedule();
}

function schedule() {
  clearTimeout(timer);
  if (via === 'gate' && active > 0) timer = setTimeout(() => { if (document.visibilityState === 'visible') void read(); else schedule(); }, LIVE_EVERY_MS);
}

/** Read again now (the Refresh button). */
export const refreshLive = () => void read();

/** What GitHub says now. `active`: this page shows the pull requests, so read them (and, behind the
 * gate, keep reading them); an inactive caller only sees what was read. */
export function useLive(repo: string | undefined, isActive: boolean): LiveState {
  const now = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => state, () => state);
  useEffect(() => {
    if (!isActive) return;
    repository = repo;
    active++;
    // Read when first needed; behind the gate, again if the last read is older than its interval.
    const age = state.answer && 'readAt' in state.answer ? Date.now() - Date.parse(state.answer.readAt) : Infinity;
    if (!state.answer || via === 'gate' && age >= LIVE_EVERY_MS) void read(); else schedule();
    return () => { active--; if (!active) clearTimeout(timer); };
  }, [repo, isActive]);
  return now;
}

// ---------- a public page: GitHub's REST API, anonymously ----------

async function anonymous(repo: string): Promise<LiveAnswer> {
  const api = `https://api.github.com/repos/${repo}`;
  const ask = async (path: string): Promise<any> => {
    const response = await fetch(`${api}${path}`, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' });
    if (response.status === 403 || response.status === 429) {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      throw Object.assign(new Error('limit'), { answer: { unavailable: 'limit', ...(reset > 0 ? { resetAt: new Date(reset * 1000).toISOString() } : {}) } });
    }
    if (response.status === 404) throw Object.assign(new Error('not-found'), { answer: { unavailable: 'not-found' } });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  };
  try {
    const now = Date.now(), days = 30, since = new Date(now - days * 86_400_000).toISOString();
    const [open, closed] = await Promise.all([ask('/pulls?state=open&sort=updated&direction=desc&per_page=50'),
      ask('/pulls?state=closed&sort=updated&direction=desc&per_page=50')]) as [any[], any[]];
    const pulls: LivePull[] = [...open, ...closed.filter(p => (p.closed_at ?? '') >= since)].map(p => ({
      number: Number(p.number), title: String(p.title ?? ''), state: p.merged_at ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      ...(p.draft ? { draft: true } : {}), author: String(p.user?.login ?? ''), branch: String(p.head?.ref ?? ''),
      fork: !!p.head?.repo?.full_name && p.head.repo.full_name !== repo, updatedAt: String(p.updated_at ?? ''), ...(p.closed_at ? { closedAt: String(p.closed_at) } : {}),
      // Linked issues: only GitHub's GraphQL API knows them, and it needs a sign-in. The build's stand.
    }));
    // Checks for the most recently updated open ones: check runs, and the older commit statuses.
    await Promise.all(open.slice(0, ANONYMOUS_CHECKS).map(async (p, k) => {
      const sha = String(p.head?.sha ?? '');
      if (!sha) return;
      const [runs, combined] = await Promise.all([ask(`/commits/${sha}/check-runs?per_page=100`), ask(`/commits/${sha}/status`)]);
      const checks: LiveCheck[] = [
        ...(runs.check_runs ?? []).map((r: any) => ({ name: String(r.name ?? ''), status: String(r.status ?? '').toUpperCase(), ...(r.conclusion ? { conclusion: String(r.conclusion).toUpperCase() } : {}) })),
        ...(combined.statuses ?? []).map((s: any) => ({ name: String(s.context ?? ''), status: s.state === 'pending' ? 'PENDING' : 'COMPLETED', conclusion: String(s.state ?? '').toUpperCase() })),
      ];
      pulls[k].checks = checks;
    }));
    return { readAt: new Date(now).toISOString(), source: 'anonymous', days, pulls };
  } catch (error) {
    return (error as { answer?: LiveAnswer }).answer ?? { unavailable: 'unreachable' };
  }
}

// ---------- what the page shows ----------

export interface Checks { state: 'running' | 'passed' | 'failed' | 'none'; done: number; total: number; failed: string[] }

/** Failed, as GitHub's own pull request page counts it; cancelled, skipped and neutral are not. */
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

export function checksOf(list: LiveCheck[]): Checks {
  const done = list.filter(c => c.status === 'COMPLETED'), failed = done.filter(c => FAILED.has(c.conclusion ?? '')).map(c => c.name);
  const state = !list.length ? 'none' : done.length < list.length ? 'running' : failed.length ? 'failed' : 'passed';
  return { state, done: done.length, total: list.length, failed };
}

/** A pull request as the page shows it: the build's, with what GitHub says now laid over it. */
export interface ShownPull extends PullSummary {
  draft?: boolean;
  /** Absent: not read live (the build's view, or past the first few anonymously). */
  checks?: Checks;
  /** Not in the build's list: newer than the build, so its records come with the next one. */
  fresh?: boolean;
  /** The issues are the build's: the live reading could not see them. */
  issuesFromBuild?: boolean;
}

export function shownPulls(build: PullSummary[], answer: LiveAnswer | undefined): ShownPull[] {
  if (!answer || !('pulls' in answer)) return build;
  const byNumber = new Map(build.map(p => [p.number, p]));
  const shown: ShownPull[] = answer.pulls.map(live => {
    const built = byNumber.get(live.number);
    byNumber.delete(live.number);
    return { ...(built ?? {}), number: live.number, title: live.title, state: live.state, author: live.author, branch: live.branch, fork: live.fork,
      updatedAt: live.updatedAt, ...(live.closedAt ? { closedAt: live.closedAt } : {}), ...(live.draft ? { draft: true } : {}),
      issues: live.issues ?? built?.issues ?? [], ...(live.issues ? {} : { issuesFromBuild: true }),
      ...(live.checks ? { checks: checksOf(live.checks) } : {}), ...(built ? {} : { fresh: true }) } as ShownPull;
  });
  // Left in the build's list but not GitHub's now: past the first 50, or closed over 30 days ago since. Kept, as the build saw them.
  for (const rest of byNumber.values()) if (rest.state === 'open' || Date.now() - Date.parse(rest.closedAt ?? rest.updatedAt) <= answer.days * 86_400_000) shown.push(rest);
  return shown.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The pull requests to show: the build's (`index.pulls`, team mode only), with GitHub's now over them. */
export function usePulls(build: PullSummary[] | undefined, repo: string | undefined, isActive: boolean): { pulls: ShownPull[]; live: LiveState } {
  const live = useLive(repo, isActive && !!build);
  return { pulls: build ? shownPulls(build, live.answer) : [], live };
}
