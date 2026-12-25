import fs from 'node:fs';
import path from 'node:path';
import { hookLoss, hookStates, installHooks } from './hookfiles.js';
import { POLICY_FILE, readPolicy } from './gitrefs.js';
import { disconnectedFile } from '../core/paths.js';

/** Whether a team file is in this folder or one above it. The repository's top is one of them, so
 * without one there is no need to start git, which costs more than the rest of this check. */
function teamFileAbove(project: string): boolean {
  for (let dir = fs.realpathSync(project); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, POLICY_FILE))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** In a team-mode repository, Wisdom's git hooks are not a choice (policy 5.30): when one is
 * missing or does not work here (the team file came with a pull, an upgrade changed a hook, the
 * install moved), any wisdom command puts them back and says so in one line (policy 5.31). Not
 * after `wisdom disconnect`, which takes them out on purpose. Returns the line to say, if any. It
 * never throws, so it never stops the command. */
export function repairHooks(project: string, dataDir: string): string | undefined {
  let bad: string[];
  try {
    if (fs.existsSync(disconnectedFile(dataDir)) || !teamFileAbove(project) || !readPolicy(project)) return undefined;
    bad = hookStates(project, dataDir).filter(({ state }) => state === 'missing' || state === 'broken').map(({ name }) => name);
  } catch { return undefined; } // A broken team file or no git: the doctor says so.
  if (!bad.length) return undefined;
  try {
    const { dir } = installHooks(project, dataDir);
    return `Wisdom's git hooks were missing or out of date here (${bad.join(', ')}), so they are set up again in ${dir}: this is a team project (${POLICY_FILE}).`;
  } catch (error) {
    return `This is a team project (${POLICY_FILE}), but Wisdom's git hooks could not be set up here (${bad.join(', ')}), so ${hookLoss(bad)}. ${error instanceof Error ? error.message : error}`;
  }
}
