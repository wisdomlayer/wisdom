/**
 * The Commits data contract: the files the builder writes and the Commits app reads.
 *
 * One builder, two sources (team: a clone of the remote, built in CI; local: this machine's
 * refs and recordings, live), one app. The app reads these files only, never git or the daemon,
 * so it can be served as static files behind the sign-in (design policy 5.19-5.26).
 *
 * Layout, all under the data folder:
 *   manifest.json                what was read and what was written; the app polls it for new data
 *   index.json                   the first page of main, active branches, people, sessions
 *   main/<page>.json             later pages of main (page 2 onward)
 *   change/<id>.json             one change: an open or merged pull request, or a branch's work
 *   commit/<sha>.json            one commit: how its record was found, its pieces, guide, sessions
 *   session/<key>/index.json     one session's turn list (see sessionPath)
 *   session/<key>/t<N>.json      one turn, in recorded order (opening a turn loads only this)
 *
 * Statuses and their reasons are decided by the builder, from what this snapshot can prove;
 * the app only shows them. The builder re-runs both checks itself on the snapshot (a guide's
 * check, guides.ts, and each step's hashes against its session), never trusting what a record
 * says it found. Everything here is plain JSON: no functions, no dates as objects.
 *
 * This file holds types only (and the version number and one path helper), so the browser app can import it.
 */
// Nothing here may import Wisdom's Node code: the browser app type-checks this file. The link
// kinds are written out (build.ts checks they match links.ts); a turn's shape has its own file.
import type { TurnItem } from '../read/turn.js';
export type { TurnItem };

export type LinkHow = 'amend' | 'rebase' | 'squash-merge' | 'rebase-merge' | 'filter-repo' | 'rewrite';
export type LinkBasis = 'git' | 'github' | 'commit-map' | 'patch-id' | 'order';

/** Raised when a file's shape changes in a way an older app cannot read. */
export const CONTRACT_VERSION = 1;

// ---------- statuses ----------

/** good: all good. look: look closer. attention: needs attention. none: no record (grey). */
export type Status = 'good' | 'look' | 'attention' | 'none';

/** Why a status is what it is. A fixed list, never raw error output (policy 5.9). */
export type ReasonCode =
  // look closer
  | 'outside-step'       // a piece no recorded step made
  | 'two-sessions'       // a piece two sessions both made
  // needs attention
  | 'session-missing'    // a session the record names is not in this snapshot
  | 'record-missing'     // a Wisdom-Record line, but no such record
  | 'order-link'         // linked by position only: the change is not identical
  | 'no-guide'           // agent work with no guide
  | 'guide-problems'     // a guide that failed its check
  | 'step-changed'       // a cited step's change is no longer in its session as recorded (trimmed, redacted, edited)
  // no record
  | 'no-record'          // no line, no record, no link
  // said, never a status: the remote's state, not a fault
  | 'session-not-fetched'; // local: a teammate's session this clone has not fetched yet (wisdom team fetch brings it)

export interface Reason {
  code: ReasonCode;
  /** The thing it is about, when there is one: a session key, a file path, the commit a link names. */
  session?: string; path?: string; commit?: string;
  /** Fixed words for `record-missing`/`no-guide`/`no-record` causes, as `wisdom team check` words them. */
  detail?: string;
}

/** A thing's status with the reasons behind it, worst first. Empty `reasons` for `good`, and for
 * a merge commit with no record (`none`: it carries no work of its own). */
export interface Verdict { status: Status; reasons: Reason[] }

// ---------- manifest.json ----------

export interface Manifest {
  contract: typeof CONTRACT_VERSION;
  wisdomVersion: string;
  /** team: read from a remote (deployed). local: this machine only (wisdom view commits). */
  mode: 'team' | 'local';
  /** owner/name when known (GitHub), shown in the top bar. */
  repository?: string;
  builtAt: string;
  /** What this build read: one listing of refs, taken once at the start, so no page mixes two moments. */
  snapshot: {
    /** The remote's name or URL in team mode; absent in local mode. */
    remote?: string;
    readAt: string;
    /** The default branch's tip at that moment. */
    head: string;
  };
  /** Every input ref and its object id. */
  inputs: Record<string, string>;
  /** Each session's version (a team session's ref): a turn file is copied from the previous
   * build while its session's version is the same, never assembled again. */
  sessions: Record<string, string>;
  /** Every file written (path relative to the data folder) and its sha256: the app compares
   * these with what it has open to say "new data, reload". */
  files: Record<string, string>;
}

// ---------- shared pieces ----------

export interface Person {
  /** A username only (git name or GitHub login), never an email. */
  username: string;
  initials: string;
}

/** A commit as a row: enough to draw it on a canvas or list it. */
export interface CommitSummary extends Verdict {
  sha: string;
  subject: string;
  author: string;
  committedAt: string;
  /** All parents, first parent first. Two or more: a merge commit. */
  parents: string[];
  /** Sessions behind it, counted, not named by harness. */
  sessions: number;
  /** Set when a link says this commit came from others (amend, rebase, squash). */
  from?: CommitOrigin;
}

/** Where a rewritten commit came from, as its link says. */
export interface CommitOrigin {
  commits: string[];
  how: LinkHow;
  basis: LinkBasis;
  /** A recorder ID or the CI job. */
  writer: string;
  pr?: number;
}

// ---------- index.json and main/<page>.json ----------

export interface Index {
  /** The default branch's name. */
  main: string;
  /** Where main's history starts: at team mode (the team file's commit), or, with no team file,
   * at the first commit Wisdom recorded here. What is older folds into `earlier`. */
  since: 'team-mode' | 'recording';
  /** The first page of main, newest first. */
  changes: MainPage;
  /** Branches with work not on main, active within `branchDays` (the app filters 7/30/90 from these). */
  branches: BranchSummary[];
  /** How far back `branches` reaches, in days (90, so every filter has its data). */
  branchDays: number;
  people: PersonSummary[];
  sessions: SessionSummary[];
  /** Team mode, when GitHub could be asked: the open pull requests and those closed in the last
   * `pullDays` days, most recently updated first (the Pull requests tab, policy 5.40). Absent in
   * local mode and when GitHub could not be asked; the tab is then not shown. */
  pulls?: PullSummary[];
  pullDays?: number;
}

/** An issue a pull request is linked to: "Closes #119" in it, or linked by hand on GitHub. */
export interface IssueRef { number: number; title: string; state: 'open' | 'closed' }

/** A pull request as GitHub listed it at build time, with its page here when the build has one. */
export interface PullSummary {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  /** The GitHub username that opened it. */
  author: string;
  branch: string;
  /** Its branch is in a fork: its commits are not in this repository's branches. */
  fork: boolean;
  updatedAt: string;
  closedAt?: string;
  issues: IssueRef[];
  /** How a merged one landed on main, when main's line shows it. */
  how?: LandHow;
  /** Its change page and what is on it: an open pull request whose branch is active here, or a merged one main's line names. */
  change?: { id: string; commits: number; sessions: number } & Verdict;
}

// ---------- live from GitHub (not a build file) ----------

/** One check on a pull request's newest commit, in GitHub's words (upper case): a check run's
 * `status` and `conclusion`, or a commit status's `state` as both (`PENDING` while it runs). */
export interface LiveCheck { name: string; status: string; conclusion?: string }

/** A pull request as GitHub says it is now (policy 5.40). `issues` is absent when the asking
 * could not read them (anonymously): the build's stand. */
export interface LivePull {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  draft?: boolean;
  author: string;
  branch: string;
  fork: boolean;
  updatedAt: string;
  closedAt?: string;
  issues?: IssueRef[];
  /** The newest commit's checks; absent when they were not read (anonymously, past the first few). */
  checks?: LiveCheck[];
}

/** The gate's `/live/pulls`, or what the browser read itself on a public page. */
export type LiveAnswer =
  | { readAt: string; source: 'viewer' | 'anonymous'; days: number; pulls: LivePull[] }
  | { unavailable: 'permissions' | 'limit' | 'not-found' | 'unreachable'; resetAt?: string };

/** One page of main's first-parent line, newest first. */
export interface MainPage {
  entries: MainEntry[];
  /** The next page's path (`main/2.json`), absent on the last page. */
  next?: string;
  /** On the last page: the commits from before `Index.since`, which can never have records, folded into one line. */
  earlier?: { commits: number; oldest: string; newest: string };
}

/** One change that landed on main: a merged pull request (or branch), or a commit made straight on it. */
export type MainEntry =
  | ({ kind: 'change'; change: string; title: string; author: string; landedAt: string; how: LandHow;
      /** The commits it put on main's first-parent line (one for a squash or merge, several for a rebase). */
      onMain: string[]; commits: number; sessions: number } & Verdict)
  | { kind: 'direct'; commit: CommitSummary };

/** How a change landed: drawn on the canvas as a merge dip, a squash comb, or rebase ties. */
export type LandHow = 'merge' | 'squash' | 'rebase' | 'unknown';

export interface BranchSummary extends Verdict {
  name: string;
  /** The change page it opens to, when it has one (an open pull request; in local mode, any branch). */
  change?: string;
  author: string;
  lastActiveAt: string;
  /** Its commits not on main, newest first, at most 10 (`commits` counts them all). */
  recent: CommitSummary[];
  commits: number;
  sessions: number;
}

export interface PersonSummary extends Person {
  commits: number; sessions: number; changes: number;
  lastActiveAt: string;
}

export interface SessionSummary {
  key: string;
  /** The harness's own session ID. */
  id: string;
  /** Kept as a plain fact; the views never colour by it. */
  harness: string;
  person: string;
  title: string;
  turns: number;
  /** The commits whose records name it. */
  commits: string[];
  lastActiveAt: string;
  /** Its folder (sessionPath): `index.json` and `t<N>.json` are inside, when this build has its turns. */
  path: string;
  /** Local: a teammate's session not fetched here yet; not a fault (`wisdom team fetch` brings it). */
  notFetched?: true;
}

// ---------- change/<id>.json ----------

export interface Change extends Verdict {
  /** The pull request number as text, or `b-<branch>` for a branch with no pull request. */
  id: string;
  /** Absent in local mode (no pull request numbers there) and for a branch with none. */
  pr?: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  author: string;
  branch: string;
  /** The commit on main it starts from. */
  base: string;
  /** Its commits, oldest first, as the branch had them. */
  commits: CommitSummary[];
  /** When merged: what it put on main, and how each new commit ties back to these commits. */
  landed?: { how: LandHow; at: string; onMain: { sha: string; merge?: true; from?: CommitOrigin }[] };
  sessions: string[];
  /** At most three things that need a look, worst first: the page opens with these. */
  needs: Reason[];
}

// ---------- commit/<sha>.json ----------

export interface Commit extends CommitSummary {
  message: string;
  /** The change it belongs to, when there is one. */
  change?: string;
  /** How its record was found, in the reader's order (policy 5.13): own record, link, Wisdom-Record line, unlinked. */
  found: { by: 'record' | 'link' | 'line' | 'unlinked'; recordId?: string; link?: CommitOrigin;
    /** Fixed words when unlinked or when the line names no record here. */
    cause?: string };
  /** Its files as its records describe them (all of them, for a squash standing for several). */
  files: FileChange[];
  /** Absent when there is none; then `guideMissing` or a `no-guide` reason says why. */
  /** `filled` of `items`: those the model left out, filled from the record (no model). */
  guide?: { text: string; writer: string; writtenAt: string; problems: string[]; costUsd?: number; seconds?: number; filled?: number; items?: number };
  guideMissing?: string;
  /** The sessions its record names, present or not. */
  sessionsNamed: CommitSession[];
}

export interface FileChange {
  path: string;
  operation: string;
  added: number; removed: number;
  binary?: true;
  pieces: Piece[];
}

/** One piece of a file's diff (a hunk, or the whole file when that is how it was matched). */
export interface Piece {
  /** The hunk header, or `whole file`. */
  header: string;
  /** recorded: made by one recorded step. two-sessions: two sessions both made it. outside: no
   * recorded step made it (or the file was excluded from recording). */
  state: 'recorded' | 'two-sessions' | 'outside';
  /** Lines of it no recorded step made, when only part of it was. */
  unexplained: number;
  /** The steps that made it, oldest first. */
  steps: StepRef[];
}

export interface StepRef {
  session: string;
  /** The ledger position (`t3/c2`, `a1/c2`, `outside`) for `wisdom open`, and its turn when the
   * position names one (a subagent's or an outside position does not). */
  position: string; turn?: number;
  /** A subagent's ID, when one made it. */
  agent?: string;
  /** observed-during-tool / external-or-unknown, unchanged from the record. */
  attribution?: string;
}

export interface CommitSession {
  key: string; id: string; harness: string; person: string;
  /** Whether this snapshot has it. Missing: the commit needs attention, unless it is `notFetched`. */
  present: boolean;
  /** Local: a teammate's session not fetched here yet; not a fault (`wisdom team fetch` brings it). */
  notFetched?: true;
  /** The commit's last point in this session, a turn number: the last turn begun when the commit was
   * made. Everything before it is the commit's history. Absent when no turn is known. */
  lastPoint?: number;
}

// ---------- session/<key>/index.json and t<N>.json ----------

export interface SessionTurns extends SessionSummary {
  /** Every turn in recorded order; `cited`: the commits citing a step in it;
   * `ends`: the commits whose last point it is, absent when there are none. */
  turnList: { turn: number; request: string; at: string; cited: string[]; ends?: string[] }[];
}

/** Where a session's files are: `session/<recorder>/<id>/` (key parts made safe for a path). */
export const sessionPath = (key: string) => `session/${key.split('/').map(part => part.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_').join('/')}`;

/** One turn as the Usage dashboard shows it: the same items, assembled in recorded order. It
 * depends on its session only (which commits cite it is in the session's turn list), so a turn
 * file is reused as long as its session has not changed. */
export interface Turn {
  session: string; turn: number; at: string;
  request: string;
  items: TurnItem[];
}
