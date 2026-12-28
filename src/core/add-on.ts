/** The add-on package (ADD_ON in version.ts, or its earlier name), if one is installed beside
 * Wisdom, and the one command group it may add. Wisdom's own commands are always its own: for a
 * command, the package is loaded only for `wisdom --help` and for a word that is no command of Wisdom's. */
import { ADD_ON, ADD_ON_BEFORE } from './version.js';

/** What an add-on package exports as `commands`: one word, `wisdom <name> ...`. */
export interface CommandGroup {
  name: string;
  /** What it is for, in one line, for `wisdom --help`. */
  about: string;
  /** Runs it with every argument after the name, as typed: its options and its own --help are
   * the package's. Returns the exit code (nothing: 0); an error thrown is printed, exit code 1. */
  run(args: string[]): Promise<number | void> | number | void;
}

/** The package and the name it is installed under, why it could not be loaded, or undefined when
 * it is not installed. The earlier name is tried only when the present one is not installed: one
 * that is there but broken is said, never hidden behind an older copy. */
export async function loadAddOn(): Promise<{ pkg: any; name: string } | { error: string } | undefined> {
  for (const name of [ADD_ON, ADD_ON_BEFORE]) {
    try { return { pkg: await import(name), name }; }
    catch (error: any) {
      const message = String(error?.message ?? error);
      // Quoted: a package that is there but lacks a file of its own is named in the message too.
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && message.includes(`'${name}'`)) continue;
      return { error: `${name} could not be loaded: ${message.split('\n')[0]}` };
    }
  }
  return undefined;
}

/** The package's command group; `own` says which words are Wisdom's, never handed over. */
export async function commandGroup(own: (word: string) => boolean): Promise<{ group: CommandGroup } | { error: string } | undefined> {
  const found = await loadAddOn();
  if (!found || 'error' in found) return found;
  const group = found.pkg.commands;
  if (group === undefined) return undefined;
  if (typeof group?.name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(group.name) || typeof group.about !== 'string' || typeof group.run !== 'function') {
    return { error: `${found.name} adds no command: its commands need a name (a lowercase word), about and run.` };
  }
  if (own(group.name)) return { error: `${found.name} cannot add wisdom ${group.name}: that name is Wisdom's own.` };
  return { group };
}
