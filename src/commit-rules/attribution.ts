/** Which recorded steps made a commit (policy 11.6): the one way a record is worked out, behind
 * one door. It matches each file's change to recorded steps by whole-file hashes (`workFor` →
 * `chainOf`), places each step in its session (`positioner`), and writes the record (`toRecord`).
 * The post-commit job, the local watcher and `glance <commit>` all ask here. There is one
 * strategy; this is no plug-in point until a second one exists. */
import type { SessionStore } from '../storage/store.js';
import { positioner } from '../read/discovery.js';
import { wisdomVersion } from '../setup/doctor.js';
import { toRecord, windowStart, windowTurns, workFor, type CommitInfo, type CommitRecord, type Target } from '../team/commits.js';

/** A commit's record, worked out from this store's recordings. `target` defaults to the
 * commit against its first parent; `made` says whether it is kept at commit time or only shown. */
export function attribute(captures: SessionStore, version: number, project: string, commit: CommitInfo,
  extra: { made: 'commit' | 'later' | 'now'; recorder?: string; target?: Target }): CommitRecord {
  const target = extra.target ?? { parent: commit.parent, rev: commit.sha, until: Date.parse(commit.committedAt) };
  const files = workFor(captures, version, project, target);
  const record = toRecord(files, positioner(captures, version), id => captures.get(id).manifest.harness,
    { commit, made: extra.made, madeAt: new Date().toISOString(), wisdomVersion: wisdomVersion(), recorder: extra.recorder });
  // A record kept at commit time names the window its guide covers: since this person's
  // previous commit on the branch, and each session's turns inside it.
  if (extra.made !== 'now' && extra.recorder && record.sessions.length) {
    const since = windowStart(project, extra.recorder, commit.parent);
    record.window = { ...(since ? { since } : {}), until: commit.committedAt };
    for (const session of record.sessions) {
      const turns = windowTurns(captures, session.id, since ? Date.parse(since.at) : undefined, target.until, session.positions);
      if (turns) session.turns = turns;
    }
  }
  return record;
}
