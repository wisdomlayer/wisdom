/** `wisdom glance` and `wisdom open`, apart from every other command: an agent runs them many
 * times in a row, so they load only what a read needs (test/modules.test.ts holds them to it).
 * The full command line (cli.ts) reads through the same functions, so the two cannot differ. */
import path from 'node:path';
import { parseArgs } from 'node:util';
import { SEARCH_WAIT, call, ensureDaemon } from './service/client.js';
import { findDataDir } from './core/paths.js';
import { rememberProject } from './core/projects.js';
import { staleHooks } from './harnesses/launch.js';
import { repairHooks } from './team/hookrepair.js';

const text = { type: 'string' } as const, list = { type: 'string', multiple: true } as const, on = { type: 'boolean' } as const;
/** The options each takes, besides --data. */
export const READ_OPTIONS = {
  glance: { cwd: text, commit: text, search: list, file: text, since: text, from: text, at: text },
  open: { cwd: text, capture: text, from: text, at: text, filter: list, raw: on },
};

export interface ReadValues {
  cwd?: string; data?: string; from?: string; at?: string;
  commit?: string; search?: string[]; file?: string; since?: string;
  capture?: string; filter?: string[]; raw?: boolean;
}

/** The data folder a command works on, put on this machine's list of Wisdom projects, for
 * wisdom uninstall: a project set up before the list existed joins it here (policy 5.36). */
export function projectData(values: { cwd?: string; data?: string }, remember = true): string {
  const explicit = values.data ?? process.env.WISDOM_DATA_DIR;
  const start = path.resolve(values.cwd ?? process.cwd());
  const found = explicit ? path.resolve(explicit) : findDataDir(start);
  if (!found) throw new Error(`${start} is not inside a Wisdom project. Run: wisdom connect`);
  if (remember) rememberProject(path.dirname(found));
  return found;
}

/** Said on stderr before a command runs: hooks that cannot run, and (`repair`) a team
 * repository's missing git hooks, put back (policy 5.31). */
export function checkHooks(dataDir: string, repair = true): void {
  const stale = staleHooks(dataDir);
  if (stale.length) console.error(`Wisdom's hooks for ${stale.join(', ')} point to a Wisdom build that has moved, so they cannot run. Run: wisdom connect`);
  const repaired = repair ? repairHooks(path.dirname(dataDir), dataDir) : undefined;
  if (repaired) console.error(repaired);
}

/** The same request an agent sends through MCP, printed as the same text. */
export async function read(command: 'glance' | 'open', first: string | undefined, values: ReadValues, dataDir: string): Promise<void> {
  const number = (flag: string, value?: string) => {
    if (value !== undefined && !/^\d+$/.test(value)) throw new Error(`${flag} needs a whole number.`);
    return value === undefined ? undefined : Number(value);
  };
  const reading = { from: number('--from', values.from), at: number('--at', values.at) };
  if (command === 'open' && !first) throw new Error('Use: wisdom open POSITION --capture CAPTURE|latest');
  const input = command === 'glance' ? { capture: first, glance: true, commit: values.commit, search: values.search, file: values.file, since: values.since, ...reading } : { capture: values.capture, open: first, filter: values.filter, raw: values.raw || undefined, ...reading };
  // A search may build its index first: the first one after a start reads every session.
  console.log((await call(await ensureDaemon(dataDir), '/ledger', input, values.search || values.file !== undefined ? SEARCH_WAIT : undefined)).text);
}

/** A reader that stops early (`| head`, `| Select-Object -First`) is not a failure. */
export function allowEarlyStop(): void {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'EPIPE') process.exit(0); throw error; });
}

/** Runs a plain `glance` or `open`. False, with nothing done, for any other command and for one
 * with a mistake in it: the full command line runs those, and has every message. */
export async function quickRead(args: string[]): Promise<boolean> {
  const command = args.find(arg => arg === 'glance' || arg === 'open') as 'glance' | 'open' | undefined;
  if (!command || args.includes('--')) return false;
  let positionals: string[], values: ReadValues;
  try { ({ positionals, values } = parseArgs({ args, allowPositionals: true, options: { data: text, ...READ_OPTIONS[command] } as {} }) as { positionals: string[]; values: ReadValues }); }
  catch { return false; }
  if (positionals[0] !== command || positionals.length > 2) return false;
  allowEarlyStop();
  try {
    const dataDir = projectData(values);
    checkHooks(dataDir);
    await read(command, positionals[1], values, dataDir);
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  return true;
}
