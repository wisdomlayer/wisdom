/** Finding filters by name (policy 11.8), in the daemon only, before a read. Three places:
 *
 *   built in        src/read-filters/builtin/, shipped with Wisdom
 *   enterprise      the `filters` of @wisdomlayer/enterprise, when it is installed
 *   the company's   .wisdom/filters/<name>.mjs (this person's), or a file wisdom-team.yaml lists
 *                   under filters.files (the team's); the file's name is the filter's name
 *
 * Two filters with one name are refused, so none hides another. A company file runs only when
 * `wisdom team trust` holds the sha256 of its exact content; it runs from those exact bytes (one
 * file, importing nothing but node: modules), so a file changed after trusting does not run. An
 * untrusted or broken filter is named in the reply and the read goes on without it. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readPolicy, trusted } from '../team/gitrefs.js';
import { FILTER_NAME, type Filter } from './types.js';
import testFailures from './builtin/test-failures.js';

export const BUILT_IN: readonly Filter[] = [testFailures];
const ENTERPRISE = '@wisdomlayer/enterprise';

export interface LoadedFilters {
  /** The filters to run, in order. */
  filters: Filter[];
  /** One line per filter asked for that does not run, and why. */
  notes: string[];
  /** The names asked for with --filter, for the continue request. */
  asked: string[];
}

interface Found { name: string; from: string; load(): Promise<Filter> }

const modules = new Map<string, Promise<Filter>>();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function shaped(value: any, name: string, from: string): Filter {
  const filter = value?.default ?? value?.filter ?? value;
  if (!filter || typeof filter.applies !== 'function' || typeof filter.filter !== 'function') throw new Error(`${from} exports no filter (an object with name, applies and filter)`);
  if (filter.name !== name) throw new Error(`${from} is named ${JSON.stringify(filter.name)}, not ${name} as its file`);
  return filter;
}

async function enterprise(): Promise<Found[]> {
  let pkg: any;
  try { pkg = await import(ENTERPRISE); }
  catch (error: any) { if (error?.code === 'ERR_MODULE_NOT_FOUND') return []; throw error; }
  const list: Filter[] = Array.isArray(pkg.filters) ? pkg.filters : Object.values(pkg.filters ?? {});
  return list.map(filter => ({ name: filter.name, from: ENTERPRISE, load: async () => filter }));
}

/** A company file: read once, trusted by its content, run from that content. */
function companyFile(file: string, label: string, dataDir: string): Found {
  const name = path.basename(file).replace(/\.m?js$/, '');
  return { name, from: label, load: async () => {
    const text = fs.readFileSync(file, 'utf8');
    if (!trusted(dataDir, text)) throw new Error(`${label} is not trusted: read it, then run wisdom team trust`);
    const key = sha256(text);
    let loaded = modules.get(key);
    if (!loaded) {
      loaded = import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`).then(module => shaped(module, name, label));
      modules.set(key, loaded);
      loaded.catch(() => modules.delete(key));
    }
    return loaded;
  } };
}

/** The company's filter files: this person's, then the team file's. */
export function companyFiles(dataDir: string, project: string): { file: string; label: string }[] {
  const own = path.join(dataDir, 'filters');
  const files = (fs.existsSync(own) ? fs.readdirSync(own) : []).filter(name => /\.m?js$/.test(name)).sort()
    .map(name => ({ file: path.join(own, name), label: `.wisdom/filters/${name}` }));
  let listed: string[] = [];
  try { listed = readPolicy(project)?.filters?.files ?? []; } catch { listed = []; }
  return [...files, ...listed.map(file => ({ file: path.resolve(project, file), label: file }))];
}

/** The filters for one read: those asked for, after those the team file switches on. */
export async function loadFilters(asked: string[], dataDir: string, project: string): Promise<LoadedFilters> {
  const notes: string[] = [];
  let on: string[] = [];
  try { on = readPolicy(project)?.filters?.on ?? []; } catch (error) { notes.push(`no filter from wisdom-team.yaml: ${error instanceof Error ? error.message : error}`); }
  for (const name of asked) if (!FILTER_NAME.test(name)) throw new Error(`"${name}" is not a filter name: lowercase words joined by hyphens, such as test-failures.`);
  const names = [...new Set([...on, ...asked])];
  if (!names.length) return { filters: [], notes, asked };
  const found: Found[] = [
    ...BUILT_IN.map(filter => ({ name: filter.name, from: 'built in', load: async () => filter })),
    ...await enterprise().catch(error => { notes.push(`${ENTERPRISE} did not load: ${error instanceof Error ? error.message : error}`); return []; }),
    ...companyFiles(dataDir, project).map(({ file, label }) => companyFile(file, label, dataDir)),
  ];
  const filters: Filter[] = [];
  for (const name of names) {
    const all = found.filter(f => f.name === name);
    if (!all.length) {
      if (asked.includes(name)) throw new Error(`No filter is named ${name}. Built in: ${BUILT_IN.map(f => f.name).join(', ')}.`);
      notes.push(`filter ${name} (switched on in wisdom-team.yaml) is not found, so it did not run`);
      continue;
    }
    if (all.length > 1) { notes.push(`filter ${name} did not run: ${all.map(f => f.from).join(' and ')} each have one by that name`); continue; }
    try { filters.push(await all[0].load()); }
    catch (error) { notes.push(`filter ${name} did not run: ${error instanceof Error ? error.message : error}`); }
  }
  return { filters, notes, asked };
}
