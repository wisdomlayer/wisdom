import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { yaml } from '../core/settings.js';

// Hooks import this module (through the commit gate), so it stays free of the database.
function writeJson(file: string, value: unknown): void {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(file + '.tmp', file);
}

/** Wisdom's hidden git refs. Nothing here touches a branch, the index or the working tree:
 * each record or session version is its own small commit under `refs/wisdom/`, which git
 * keeps and pushes like any ref but never checks out.
 *
 * Locally:   refs/wisdom/records/<commit>             one record per commit
 *            refs/wisdom/sessions/<recorder>/<session> one append-only history per session
 *            refs/wisdom/deleted                       the team's deletion list
 * On the team's remote, the same under refs/wisdom/<repo-id>/, so one session repository can
 * serve several code repositories.
 */

export interface GitOptions { input?: string | Buffer; env?: NodeJS.ProcessEnv }

export function git(cwd: string, args: string[], options: GitOptions = {}): Buffer {
  return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd, windowsHide: true, maxBuffer: 512 * 1024 * 1024,
    input: options.input, env: options.env ? { ...process.env, ...options.env } : undefined, stdio: ['pipe', 'pipe', 'pipe'] });
}
export const gitText = (cwd: string, args: string[], options?: GitOptions) => git(cwd, args, options).toString('utf8').trim();

/** The message git printed when it failed, for a person to read. */
export function gitError(error: unknown): string {
  const stderr = (error as { stderr?: Buffer | string })?.stderr;
  const lines = String(stderr ?? (error instanceof Error ? error.message : error)).trim().split(/\r?\n/).filter(Boolean);
  const main = lines.find(line => /^(fatal|error): /.test(line)) ?? lines.at(-1) ?? 'git failed';
  return main.replace(/^(fatal|error): /, '').replace(/\.$/, '');
}

/** The repository's git folder and its shared folder (they differ in a linked worktree),
 * found by walking up from `cwd`. Undefined outside a repository. */
export function gitDirs(cwd: string): { gitDir: string; common: string } | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git');
    if (fs.existsSync(dotGit)) {
      let gitDir = dotGit;
      if (fs.statSync(dotGit).isFile()) {
        const named = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1]?.trim();
        if (!named) return undefined;
        gitDir = path.resolve(dir, named);
      }
      const commonFile = path.join(gitDir, 'commondir');
      const common = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir;
      return { gitDir, common };
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** HEAD's commit, read from git's own files without starting git, since the daemon asks every
 * second and starting a process each time would hold up hooks. `null` when the files are in a
 * shape this does not read (then ask git); undefined when there is no commit yet. */
export function readHead(cwd: string): string | null | undefined {
  try {
    const dirs = gitDirs(cwd);
    if (!dirs) return undefined;
    // Newer git can keep refs in a reftable instead of files; only git reads those.
    if (fs.existsSync(path.join(dirs.common, 'reftable'))) return null;
    const head = fs.readFileSync(path.join(dirs.gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) return head;
    const ref = /^ref:\s*(refs\/\S+)$/.exec(head)?.[1];
    if (!ref) return null;
    for (const base of [dirs.gitDir, dirs.common]) {
      const file = path.join(base, ...ref.split('/'));
      if (fs.existsSync(file)) { const sha = fs.readFileSync(file, 'utf8').trim(); return /^[0-9a-f]{40}$/.test(sha) ? sha : null; }
    }
    const packed = path.join(dirs.common, 'packed-refs');
    if (fs.existsSync(packed)) {
      for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
        const [sha, name] = line.trim().split(' ');
        if (name === ref && /^[0-9a-f]{40}$/.test(sha)) return sha;
      }
    }
    return undefined;
  } catch { return null; }
}

export function isRepo(cwd: string): boolean {
  try { return gitText(cwd, ['rev-parse', '--is-inside-work-tree']) === 'true'; } catch { return false; }
}

export function topLevel(cwd: string): string { return gitText(cwd, ['rev-parse', '--show-toplevel']); }

export function refExists(cwd: string, ref: string): boolean {
  try { git(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]); return true; } catch { return false; }
}

export function resolve(cwd: string, ref: string): string | undefined {
  try { return gitText(cwd, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]); } catch { return undefined; }
}

/** Refs under a prefix, with what they point to. */
export function listRefs(cwd: string, prefix: string): Map<string, string> {
  const out = gitText(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', prefix]);
  return new Map(out ? out.split('\n').map(line => { const [ref, sha] = line.split(' '); return [ref, sha] as [string, string]; }) : []);
}

/** Who Wisdom's own commits are by: the person's git identity, else a plain placeholder.
 * Committer is always Wisdom, so these commits are never mistaken for code commits. */
function identityEnv(cwd: string): NodeJS.ProcessEnv {
  const config = (key: string) => { try { return gitText(cwd, ['config', key]); } catch { return ''; } };
  const name = config('user.name') || 'Wisdom', email = config('user.email') || 'wisdom@localhost';
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: 'Wisdom', GIT_COMMITTER_EMAIL: 'wisdom@localhost' };
}

/** A commit holding these files, on top of `parent` when given. */
export function commitFiles(cwd: string, files: Record<string, string | Buffer>, message: string, parent?: string): string {
  const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([name, content]) => {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Unsafe file name for a Wisdom ref: ${name}`);
    return `100644 blob ${gitText(cwd, ['hash-object', '-w', '--stdin'], { input: content })}\t${name}`;
  });
  const tree = gitText(cwd, ['mktree'], { input: entries.join('\n') + '\n' });
  return gitText(cwd, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message], { env: identityEnv(cwd) });
}

/** Many objects in one git process (`ref:path`, a sha, `sha^{commit}`...), in the order asked:
 * undefined for one that is not there. `check`: only whether each is there, not its bytes. */
export function catFiles(cwd: string, specs: string[], check = false): (Buffer | undefined)[] {
  if (!specs.length) return [];
  const out = git(cwd, ['cat-file', check ? '--batch-check' : '--batch'], { input: specs.join('\n') + '\n' });
  const found: (Buffer | undefined)[] = [];
  let at = 0;
  for (let k = 0; k < specs.length; k++) {
    const end = out.indexOf(0x0a, at);
    const header = out.subarray(at, end).toString('utf8');
    at = end + 1;
    if (/ (missing|ambiguous)$/.test(header)) { found.push(undefined); continue; }
    if (check) { found.push(Buffer.alloc(0)); continue; }
    const size = Number(header.split(' ')[2]);
    found.push(out.subarray(at, at + size));
    at += size + 1;
  }
  return found;
}

export function readFile(cwd: string, ref: string, name: string): Buffer | undefined {
  try { return git(cwd, ['cat-file', 'blob', `${ref}:${name}`]); } catch { return undefined; }
}

export function setRef(cwd: string, ref: string, sha: string, old?: string): void {
  git(cwd, ['update-ref', ref, sha, ...(old ? [old] : [])]);
}

/** Many refs in one git process, all or none: `sha` undefined deletes. Each must still be at
 * `old` (undefined: not there), so a change made meanwhile is never overwritten. */
export function setRefs(cwd: string, changes: { ref: string; sha?: string; old?: string }[]): void {
  if (!changes.length) return;
  const none = '0'.repeat((changes[0].sha ?? changes[0].old ?? '').length || 40);
  git(cwd, ['update-ref', '--stdin'], { input: changes.map(({ ref, sha, old }) => sha ? `update ${ref} ${sha} ${old ?? none}\n` : `delete ${ref} ${old ?? ''}\n`).join('') });
}

/** Is `older` reached from `newer` (or the same)? */
export function isAncestor(cwd: string, older: string, newer: string): boolean {
  try { git(cwd, ['merge-base', '--is-ancestor', older, newer]); return true; } catch { return false; }
}

export function deleteRef(cwd: string, ref: string): void { try { git(cwd, ['update-ref', '-d', ref]); } catch { /* already gone */ } }

/** A name git accepts as one ref component. */
export const refSafe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').replace(/\.lock$/, '_lock') || '_';

export const recordRef = (commit: string) => `refs/wisdom/records/${commit}`;
export const sessionRef = (key: string) => `refs/wisdom/sessions/${key}`;
export const remoteRef = (repoId: string, local: string) => local.replace(/^refs\/wisdom\//, `refs/wisdom/${repoId}/`);
/** Where `git pull` puts the team's records and links once `wisdom team sync on` asked git to
 * bring them: a namespace of their own, so a fetch that prunes (fetch.prune) only ever removes
 * copies of the remote, never a record or link of this clone's that is not pushed yet. */
export const FETCHED_RECORDS = 'refs/wisdom/fetched/records/';
/** The record of each commit as this clone first saw its final guide on the remote. Only Wisdom
 * writes it and no fetch does, so a `git pull` (wisdom team sync) cannot change what was seen. */
export const FINAL_RECORDS = 'refs/wisdom/final/';
export const FETCHED_LINKS = 'refs/wisdom/fetched/links/';

/** `git patch-id --stable` of a commit against its first parent: a hash of the change itself,
 * with line numbers and whitespace left out, so a commit moved onto another base keeps it.
 * Undefined for a merge, a commit with no change, or one this clone does not have. */
export function patchId(cwd: string, commit: string): string | undefined {
  try {
    const parents = gitText(cwd, ['log', '-1', '--format=%P', commit]).split(' ').filter(Boolean);
    if (parents.length > 1) return undefined;
    const diff = git(cwd, ['diff-tree', '-p', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--root', commit]);
    return gitText(cwd, ['patch-id', '--stable'], { input: diff }).split(' ')[0] || undefined;
  } catch { return undefined; }
}

// ---------- policy and recorder ----------

/** `wisdom-team.yaml`, committed at the repository's top: its presence is team mode. Without
 * it Wisdom is in local mode, and nothing is pushed, gated or checked. */
export interface Policy {
  version: 1;
  /** Names this repository's refs on the remote; made once when team mode starts (wisdom connect). */
  repoId: string;
  /** The remote sessions and records go to. Default `origin`. */
  remote?: string;
  /** Put the recorder's git name and email in each session it pushes (default true). */
  identity?: boolean;
  /** An agent's commit waits for a checked guide, and the PR check needs one (default true). */
  requireGuides?: boolean;
  /** `wisdom team prune` removes pushed sessions older than this many days. */
  retentionDays?: number;
  /** Prune keeps sessions a pushed record still points to (default true). */
  keepReferenced?: boolean;
  /** A command run on each session file before it is pushed, with the file's path as its
   * last argument. It may change the file; a non-zero exit stops that session's upload. */
  check?: string;
  /** Who writes commit guides, and how. `model` defaults to Claude Haiku 5.5 through Claude Code;
   * `command` names any other writer: it reads the prompt on stdin, prints the guide, and
   * finds the model in WISDOM_GUIDE_MODEL. `turns`, `timeoutSeconds` and `extra` are as in
   * wisdom.yaml. In team mode these come from this file only: a person's own wisdom.yaml guide
   * settings are ignored, so every teammate's guides are written the same way. A person still
   * decides whether a model writes theirs (`wisdom guide model on`; off by default). */
  guides?: { model?: string; command?: string; turns?: number; timeoutSeconds?: number; extra?: string };
  /** Read filters (src/read-filters/): `on` runs these on every `open` here unless it asks
   * --raw; `files` are the team's own filter files, paths from the repository's top, each run
   * only after `wisdom team trust` on that machine, by its exact content. */
  filters?: { on?: string[]; files?: string[] };
  /** Where the team's sessions, records and links live (team/team-store/). `git`, the default:
   * hidden refs in `remote`. Another store needs the Wisdom enterprise package. */
  store?: string;
}

/** Every `Wisdom-Record:` line in a commit's message, last first: a squash or a revert can
 * carry several, and the commit's own is the one added last. */
export function recordIds(cwd: string, commit: string): string[] {
  try {
    const message = gitText(cwd, ['log', '-1', '--format=%B', commit]);
    return [...message.matchAll(/^Wisdom-Record:\s*(r-[a-f0-9]{8,})\s*$/gm)].map(match => match[1]).reverse();
  } catch { return []; }
}

export const POLICY_FILE = 'wisdom-team.yaml';
/** The team file of 0.6.0-beta.0. It is no longer read; `oldPolicyNote` says so. */
export const OLD_POLICY_FILE = 'wisdom-team.json';

/** A line for a repository that has only the old team file, which Wisdom no longer reads:
 * such a repository is in local mode, and without this nothing would say so. */
export function oldPolicyNote(cwd: string): string | undefined {
  let top: string;
  try { top = topLevel(cwd); } catch { return undefined; }
  if (!fs.existsSync(path.join(top, OLD_POLICY_FILE)) || fs.existsSync(path.join(top, POLICY_FILE))) return undefined;
  return `This repository has ${OLD_POLICY_FILE}, which Wisdom no longer reads, so it is in local mode: no link line on commits, nothing pushed. `
    + `To keep team mode, an admin converts it to ${POLICY_FILE} (the same fields, in YAML) and commits that.`;
}

/** Whether a commit was made in team mode: its tree holds the policy file. Work committed
 * before team mode was turned on (local mode) stays private: its records are never pushed and
 * no guide is written for them at push time. The same answer on every clone. */
export function teamCommit(cwd: string, sha: string): boolean {
  try { git(cwd, ['cat-file', '-e', `${sha}:${POLICY_FILE}`]); return true; } catch { return false; }
}

export function readPolicy(cwd: string): Policy | undefined {
  let top: string;
  try { top = topLevel(cwd); } catch { return undefined; }
  const file = path.join(top, POLICY_FILE);
  if (!fs.existsSync(file)) return undefined;
  let policy: Policy;
  try { policy = yaml().parse(fs.readFileSync(file, 'utf8')) as Policy; }
  catch (error) { throw new Error(`${file} is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0] : error}`); }
  if (policy?.version !== 1 || typeof policy.repoId !== 'string' || !/^[A-Za-z0-9._-]{8,}$/.test(policy.repoId)) {
    throw new Error(`${file} is not a Wisdom team policy this version reads (version 1, a repoId of 8+ letters, digits, . _ -).`);
  }
  // The same rules as wisdom.yaml's guides section (core/settings.ts).
  const guides = policy.guides;
  const wrong = (field: string, rule: string) => new Error(`${file}: guides.${field} must be ${rule}.`);
  if (guides?.model !== undefined && (typeof guides.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/.test(guides.model))) throw wrong('model', 'a model name such as claude-haiku-5-5');
  if (guides?.turns !== undefined && !(Number.isInteger(guides.turns) && guides.turns >= 5 && guides.turns <= 60)) throw wrong('turns', 'a whole number from 5 to 60');
  if (guides?.timeoutSeconds !== undefined && !(Number.isInteger(guides.timeoutSeconds) && guides.timeoutSeconds >= 30 && guides.timeoutSeconds <= 300)) throw wrong('timeoutSeconds', 'a whole number from 30 to 300');
  if (guides?.extra !== undefined && (typeof guides.extra !== 'string' || guides.extra.length > 2000)) throw wrong('extra', 'text of at most 2,000 characters');
  if (policy.store !== undefined && (typeof policy.store !== 'string' || !/^[a-z][a-z0-9-]*$/.test(policy.store))) throw new Error(`${file}: store must be a store's name, such as git.`);
  const filters = policy.filters;
  const words = (value: unknown, test: (item: string) => boolean) => value === undefined || Array.isArray(value) && value.every(item => typeof item === 'string' && test(item));
  if (filters !== undefined && (typeof filters !== 'object' || filters === null || Object.keys(filters).some(key => key !== 'on' && key !== 'files'))) throw new Error(`${file}: filters may hold on and files only.`);
  if (!words(filters?.on, item => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(item))) throw new Error(`${file}: filters.on must be a list of filter names, such as [test-failures].`);
  if (!words(filters?.files, item => /\.m?js$/.test(item) && !path.isAbsolute(item) && !item.split(/[\\/]/).includes('..'))) throw new Error(`${file}: filters.files must be a list of .mjs or .js paths inside the repository.`);
  return policy;
}

/** The commands a policy runs on this machine: a check before each push, and a guide writer. */
export const policyCommands = (policy: Policy | undefined) => [policy?.check, policy?.guides?.command].filter((command): command is string => !!command);

/** Anyone who can change wisdom-team.yaml can change these commands, so each person trusts them
 * once (`wisdom team trust`), by their exact text, on their own machine: a changed command is
 * not trusted until they look again. Only the text is compared, not a script the command runs. */
const trustFile = (dataDir: string) => path.join(dataDir, 'trusted-commands.json');
const fingerprint = (command: string) => createHash('sha256').update(command).digest('hex');

export function trusted(dataDir: string, command: string): boolean {
  try { return (JSON.parse(fs.readFileSync(trustFile(dataDir), 'utf8')) as string[]).includes(fingerprint(command)); }
  catch { return false; }
}

export function trustCommands(dataDir: string, commands: string[]): void {
  let known: string[] = [];
  try { known = JSON.parse(fs.readFileSync(trustFile(dataDir), 'utf8')); } catch { /* a new file */ }
  writeJson(trustFile(dataDir), [...new Set([...known, ...commands.map(fingerprint)])]);
}

export const untrustedNote = (command: string) =>
  `${POLICY_FILE} asks to run \`${command}\` on this machine, and you have not trusted it yet. Read it, then run: wisdom team trust`;

export function writePolicy(cwd: string): { file: string; policy: Policy; created: boolean } {
  const file = path.join(topLevel(cwd), POLICY_FILE);
  if (fs.existsSync(file)) return { file, policy: readPolicy(cwd)!, created: false };
  const policy: Policy = { version: 1, repoId: randomUUID(), remote: 'origin', identity: true, requireGuides: true, keepReferenced: true };
  fs.writeFileSync(file, `# Wisdom team mode: committed, it turns team mode on for everyone; removed, Wisdom is in local mode.
# A line starting with # is an option: remove the "# " to use it. See docs/team.md.
version: 1
repoId: ${policy.repoId}
remote: origin              # where sessions and commit records are pushed
# store: git                # where the team's sessions and records live: git (hidden refs in remote)
identity: true              # each pushed session names its recorder's git name and email
requireGuides: true         # an agent commit needs a guide that passed its check
keepReferenced: true        # prune keeps sessions a commit record still points to
# retentionDays: 30         # wisdom team prune removes pushed sessions older than this
# check: node scan.mjs      # run on each session file before it is pushed; a non-zero exit holds it back
#                           #   (each person runs it only after: wisdom team trust)
# guides:                   # how every teammate's guides are written; each person's wisdom.yaml guide settings are ignored
#   model: claude-haiku-5-5   # the model that writes guides
#   turns: 30               # how much of the sessions it may read; fewer is cheaper
#   timeoutSeconds: 150     # give up on one guide after this long
#   extra: ""               # the team's own instruction, e.g. "Name the tests run."
#   command: ""             # another writer: reads the prompt on stdin and prints the guide (needs wisdom team trust)
# filters:                  # read filters for agents (docs/usage.md#filters); --raw always shows an item whole
#   on: [test-failures]     # run on every open, labelled where they leave something out
#   files: []               # the team's own filter files (each person runs them only after: wisdom team trust)
`);
  return { file, policy, created: true };
}

/** A random ID made once per data folder: whose sessions these are, without naming anyone. */
export function recorderId(dataDir: string): string {
  const file = path.join(dataDir, 'recorder.json');
  try { const id = JSON.parse(fs.readFileSync(file, 'utf8')).id; if (typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)) return id; } catch { /* made below */ }
  const id = randomUUID();
  fs.mkdirSync(dataDir, { recursive: true });
  writeJson(file, { id, createdAt: new Date().toISOString() });
  return id;
}

/** This data folder's recorder ID if it has one; never makes one (a reader's question). */
export function recorderIn(dataDir: string): string | undefined {
  try { const id = JSON.parse(fs.readFileSync(path.join(dataDir, 'recorder.json'), 'utf8')).id; return typeof id === 'string' && /^[A-Za-z0-9-]+$/.test(id) ? id : undefined; } catch { return undefined; }
}

/** The person's git identity, labelled as such: git does not verify it. */
export function gitIdentity(cwd: string): { name: string; email: string; basis: 'git config' } | undefined {
  try {
    const name = gitText(cwd, ['config', 'user.name']), email = gitText(cwd, ['config', 'user.email']);
    return name || email ? { name, email, basis: 'git config' } : undefined;
  } catch { return undefined; }
}
