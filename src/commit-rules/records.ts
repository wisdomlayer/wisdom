/** How a clone settles a commit's record when the team's copy arrives (policy 11.6): the rule
 * alone, with no git and no store. `bringRecords` (team/team.ts) reads the versions, asks this,
 * and writes what it says. Each version is read only when the rule needs it, so a store pays
 * for no reads the rule skips. */
import type { CommitRecord, RecordGuide } from '../team/commits.js';

/** A guide that passed its check: the only kind a final guide can be. */
export const passed = (guide: RecordGuide | undefined): boolean => !!guide && !guide.problems.length;

/** One version of a commit's record, read on demand. */
export interface Stored {
  version: string;
  record(): CommitRecord | undefined;
  bytes(): Buffer | undefined;
}

/** Whether `older` is in the history of `newer` (the store's `descends`). */
export type Descends = (older: string, newer: string) => boolean;

export type Settle =
  | { do: 'keep' }
  | { do: 'take'; guideLost: boolean }
  | { do: 'mergeGuide'; record: CommitRecord };

/** This clone's record against the team's:
 *
 *   the same version                  keep it
 *   no record of its own here         take the team's
 *   the team's has a final guide      take the team's; a guide written here is lost
 *   the team's builds on this one     take the team's
 *   this one builds on the team's     keep it: the next push sends it
 *   both changed                      the team's with this one's passing guide, else the team's
 *
 * `mergeGuide` carries the record to write, built on the team's version. */
export function settleRecord(our: Stored | undefined, their: Stored, descends: Descends): Settle {
  if (our?.version === their.version) return { do: 'keep' };
  if (!our) return { do: 'take', guideLost: false };
  const theirs = their.record(), ours = our.record();
  const take = (): Settle => ({ do: 'take',
    guideLost: !!ours?.guide && ours.guide.text !== theirs?.guide?.text && !descends(our.version, their.version) });
  if (passed(theirs?.guide) || descends(our.version, their.version)) return take();
  if (descends(their.version, our.version)) return { do: 'keep' };
  if (theirs && passed(ours?.guide)) {
    const { guideMissing: _, ...rest } = theirs;
    return { do: 'mergeGuide', record: { ...rest, guide: ours!.guide } };
  }
  return take();
}

/** The team's copy against the one this clone first saw with a final guide (`seen`), and the
 * final copy kept (`final`). A final guide that reads differently on the team now was changed by
 * something other than Wisdom: the copy seen first is put back (`restore`). `final` says whether
 * the version that stands is a new final one to keep. */
export function settleFinal(seen: Stored | undefined, their: Stored, final: string | undefined): { restore: boolean; final: boolean; stands: Stored } {
  let stands = their, restore = false;
  if (seen && seen.version !== their.version && passed(seen.record()?.guide) && seen.bytes()?.equals(their.bytes() ?? Buffer.alloc(0)) === false) {
    restore = true;
    stands = seen;
  }
  return { restore, final: stands.version !== final && passed(stands.record()?.guide), stands };
}
