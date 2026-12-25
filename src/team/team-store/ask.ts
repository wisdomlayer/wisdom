/** A read of a session that is not on this machine, asked of the team's store (docs/team.md,
 * docs/policy.md). Only a store that offers `read` is asked; the git store does not, so nothing is
 * sent and nothing changes there. What leaves this machine is the request, never a recording. */
import { readPolicy, type Policy } from '../gitrefs.js';
import { teamRemote, type StoreRead } from './index.js';

/** Less than the 30 seconds a command waits for the daemon, so the reason reaches the person. */
const WAIT = 20_000;

/** The store's reply under a line saying where it was read. Where no store is asked, `missing`: the
 * error a read gives without one. Where one is, and has no reply: `absent`, that no session here
 * goes by that name, with what the store said. */
export async function askStore(project: string, request: StoreRead, missing: Error, absent = missing.message, wait = WAIT): Promise<string> {
  let policy: Policy | undefined;
  try { policy = readPolicy(project); } catch { throw missing; } // A broken team file: the doctor says so.
  if (!policy?.store || policy.store === 'git') throw missing;
  const because = (words: string) => new Error(`${absent} ${words}`);
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

  let remote;
  try { remote = await teamRemote(project, policy); }
  catch (error) { throw because(`The team's store was not asked: ${reason(error)}`); }
  if (!remote.read) throw missing;
  const late = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let text: string | undefined;
  try {
    text = await Promise.race([remote.read(request, late.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error(`no answer in ${wait / 1000} seconds`)); late.abort(); }, wait); })]);
    if (text !== undefined && typeof text !== 'string') throw new Error('its answer is not text');
  } catch (error) { throw because(`The team's store (${remote.name}) was asked too: ${reason(error)}`); }
  finally { clearTimeout(timer); }
  if (text === undefined) throw because(`The team's store (${remote.name}) has none you can read either.`);
  return `read from the team's store (${remote.name}): this session is not on this machine\n${text}`;
}
