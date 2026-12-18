/**
 * Local Commits: the Commits builder over this machine alone (design policy 5.20). This
 * project's branches (main included), its commit records and links, its own recordings, read
 * through ReadStore as any process but the daemon reads them, and the teammates' sessions
 * `wisdom team fetch` brought here. Nothing is fetched or compared with a remote, and no team
 * file is needed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gitText, listRefs, recorderIn } from '../team/gitrefs.js';
import { ReadStore } from '../storage/readstore.js';
import { remoteSessions, storeEvidence, type RemoteSessions } from './evidence.js';
import { readDeleted } from '../team/team.js';
import { commitData } from '../commit-data/index.js';
import type { SessionStore } from '../storage/store.js';
import { buildData, writeData, type BuildInput } from './build.js';
import type { Manifest } from './contract.js';

/** Where local builds go: beside the recordings, never committed or shared. */
export const commitsDataDir = (dataDir: string) => path.join(dataDir, 'commits', 'data');

/** git's answer, or empty when it has none (no origin, a detached HEAD, no commit yet). */
const maybe = (project: string, args: string[]) => { try { return gitText(project, args); } catch { return ''; } };

const version = () => JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version as string;

/** The default branch here: the one origin's HEAD names if this clone has it, else main or
 * master, else the branch checked out. Undefined when there is no commit yet. */
export function localMain(project: string): string | undefined {
  const heads = listRefs(project, 'refs/heads/');
  const has = (name: string) => heads.has(`refs/heads/${name}`);
  const origin = maybe(project, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '');
  for (const name of [origin, 'main', 'master']) if (name && has(name)) return name;
  const current = maybe(project, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return current && has(current) ? current : [...heads.keys()][0]?.slice('refs/heads/'.length);
}

/** What changes a local build: branch tips, Wisdom's refs, and each session's newest record. */
export function localSignature(project: string, store: ReadStore): string {
  // Branch tips, then Wisdom's commit data, one "name version" a line (as git's for-each-ref once gave them).
  let refs = '';
  try { refs = [...listRefs(project, 'refs/heads/'), ...commitData(project).fingerprint()].map(([name, version]) => `${name} ${version}`).join('\n'); } catch { refs = ''; }
  const sessions = [...store.database.sessionVersions()].sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => `${id}=${n}`).join(',');
  return `${refs}\n${sessions}`;
}

/** The teammates' sessions on this machine: what `wisdom team fetch` brought (its refs in
 * refs/wisdom/fetched/sessions/), read into a cache of Commits' own beside its data. */
export const commitsSharedDir = (dataDir: string) => path.join(dataDir, 'commits', 'shared');

/** The build input for this machine: its own recordings, and the teammates' sessions fetched
 * here. Each session's version is its newest record (its fetched ref, for a teammate's), so a
 * turn file is made again only when its session changed. */
export function localInput(project: string, store: ReadStore, main: string,
  fetched: Pick<RemoteSessions, 'stores' | 'all' | 'ids' | 'version'> = { stores: () => undefined, all: () => [], ids: () => [], version: () => undefined },
  recorder?: string): BuildInput {
  const versions = store.database.sessionVersions();
  const held = new Set(store.database.manifests().map(m => m.captureId));
  // A store only for a session it holds: a session recorded elsewhere and not fetched, or deleted,
  // is missing, never a step that "changed" (checkStep tells the two apart by this).
  // Each session by its recorder: this machine's own only when the record says it is (policy 5.41);
  // a record with no recorder, the one session here with that ID.
  const lookup = (id: string, by?: string): SessionStore | undefined => {
    const own = held.has(id) ? store : undefined;
    if (by) return by === recorder ? own : fetched.stores(id, by);
    const all = [...(own ? [own] : []), ...fetched.all(id)];
    return all.length === 1 ? all[0] : undefined;
  };
  const evidence = storeEvidence(lookup, () => [...new Set([...held, ...fetched.ids()])],
    (id, by) => lookup(id, by) === store ? (versions.has(id) ? `r${versions.get(id)}` : undefined) : fetched.version(id, by));
  const branches = [...listRefs(project, 'refs/heads/').keys()].map(ref => ref.slice('refs/heads/'.length))
    .filter(name => name !== main).map(name => ({ name, ref: `refs/heads/${name}` }));
  return { project, mode: 'local', main: { name: main, ref: `refs/heads/${main}` }, branches, evidence, wisdomVersion: version(), here: { recorder, deleted: deletedKeys(project) } };
}

/** The team's deletion list, as this clone last fetched it. */
function deletedKeys(project: string): Set<string> {
  try { return new Set(readDeleted(project).map(d => d.key)); } catch { return new Set(); }
}

/** Build this machine's Commits data into `out`. Undefined when there is nothing to build yet. */
export function buildLocal(project: string, dataDir: string, out = commitsDataDir(dataDir)): { manifest: Manifest; made: number; reused: number } | undefined {
  const main = localMain(project);
  if (!main) return undefined;
  const store = new ReadStore(dataDir);
  const fetched = remoteSessions(project, commitsSharedDir(dataDir));
  try {
    const input = localInput(project, store, main, fetched, recorderIn(dataDir));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    return writeData(out, input, buildData(input));
  } finally { fetched.close(); store.close(); }
}
