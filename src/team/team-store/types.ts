/** Where the team's Wisdom data lives (policy 11.4): the one door every exchange with it goes
 * through. Commit data here is read and written through the repositories (commit-data/); this
 * port only moves versions between this clone and the team's store. What a push or a fetch is
 * about, how records settle, what is redacted and checked: that is team.ts, and the same for
 * every store.
 *
 * Today's adapter is the team's own git remote (git-remote.ts): hidden refs under
 * refs/wisdom/<repoId>/. The code's git is never behind this port (policy 11.5); only Wisdom's
 * own data is. */

/** One thing the team holds: a commit's record or link, a recorder's session (`<recorder>/<id>`),
 * or the team's deletion list (id ''). */
export type TeamKind = 'record' | 'link' | 'session' | 'deleted';
export interface TeamItem { kind: TeamKind; id: string }
/** An item at one version, as this clone holds it. */
export interface Versioned extends TeamItem { version: string }

/** What the team holds, as read at one moment. */
export interface TeamIndex {
  get(item: TeamItem): string | undefined;
  has(item: TeamItem): boolean;
  /** Every id of one kind the team holds. */
  ids(kind: TeamKind): string[];
  /** How many items, of every kind. */
  readonly size: number;
}

/** A send the team's store did not take, with the store's own reason. Nothing of it is assumed
 * to have arrived; the caller decides whether to settle and try again. */
export class SendFailed extends Error {
  constructor(readonly reason: string) { super(reason); this.name = 'SendFailed'; }
}

/** The store the team file names is not in this process: the enterprise package is not installed
 * (`not-installed`), does not have that store (`not-offered`), or could not be loaded (`broken`).
 * Nothing was tried, so there is nothing to retry until it is there. */
export class StoreMissing extends Error {
  constructor(message: string, readonly why: 'not-installed' | 'not-offered' | 'broken') { super(message); this.name = 'StoreMissing'; }
}

/** One glance or open, exactly as it was asked: the session as typed, and the position. */
export interface StoreRead { capture: string; glance?: true; open?: string; from?: number; at?: number; filter?: string[]; raw?: true }

export interface TeamRemote {
  /** For messages: the remote's name (`origin`), or the store's. */
  readonly name: string;
  /** What the team holds now. Throws, saying how to name another, when it cannot be reached. */
  index(): Promise<TeamIndex>;
  /** Bring these items beside this clone's own (the `team` scope; the deletion list replaces this
   * clone's): those `index` holds that this clone does not have in that version. Returns how many came. */
  bring(index: TeamIndex, items: TeamItem[]): Promise<number>;
  /** Bring every item of these kinds `index` holds. Only for what is about the whole team
   * (`team delete`, `prune`, the team's Commits build, a lookup by what is inside records). */
  bringAll(index: TeamIndex, kinds: TeamKind[]): Promise<void>;
  /** Put these versions in the team's store, and take those items out, in one go. Never
   * overwrites a version that does not build on the one there. Throws SendFailed. */
  send(put: Versioned[], remove?: TeamItem[]): Promise<void>;
  /** Optional: answer a read of a session it holds, with the text `glance` or `open` prints. Asked
   * only for a session no recording or copy on this machine matches. Undefined: none by that name
   * this person may read. Throws, with a message to show, when it cannot answer. */
  read?(request: StoreRead, signal: AbortSignal): Promise<string | undefined>;
}
