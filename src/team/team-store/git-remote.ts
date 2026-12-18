/** The team's store as the team's own git remote, as Wisdom has always kept it: each item a
 * hidden ref under refs/wisdom/<repoId>/, never a branch, never to Wisdom.
 *
 *   record   refs/wisdom/<repoId>/records/<commit>   here: refs/wisdom/fetched/records/<commit>
 *   link     refs/wisdom/<repoId>/links/<commit>     here: refs/wisdom/fetched/links/<commit>
 *   session  refs/wisdom/<repoId>/sessions/<key>     here: refs/wisdom/fetched/sessions/<key>
 *   deleted  refs/wisdom/<repoId>/deleted            here: refs/wisdom/deleted
 *
 * Fetches pass --no-prune, always: a prune would delete every record of this clone's not pushed
 * yet, since the remote lacks it. They move only what is asked (policy 5.22), the refs on git's
 * stdin, so thousands never meet Windows' command-line limit. Pushes are fast-forward only. */
import { git, gitError, gitText, listRefs } from '../gitrefs.js';
import { itemRef } from '../../commit-data/git-refs.js';
import { SendFailed, type TeamIndex, type TeamItem, type TeamKind, type TeamRemote, type Versioned } from './types.js';

const FOLDER: Record<TeamKind, string> = { record: 'records/', link: 'links/', session: 'sessions/', deleted: 'deleted' };
const HERE: Record<TeamKind, (id: string) => string> = {
  record: id => itemRef('records', 'team', id),
  link: id => itemRef('links', 'team', id),
  session: id => itemRef('sessions', 'team', id),
  deleted: () => itemRef('deletions', 'own', ''),
};

export function gitRemote(project: string, remote: string, repoId: string): TeamRemote {
  const base = `refs/wisdom/${repoId}/`;
  const there = ({ kind, id }: TeamItem) => kind === 'deleted' ? base + FOLDER.deleted : base + FOLDER[kind] + id;
  const indexOf = (refs: Map<string, string>): TeamIndex => ({
    get: item => refs.get(there(item)),
    has: item => refs.has(there(item)),
    ids: kind => kind === 'deleted' ? (refs.has(base + FOLDER.deleted) ? [''] : [])
      : [...refs.keys()].filter(ref => ref.startsWith(base + FOLDER[kind])).map(ref => ref.slice(base.length + FOLDER[kind].length)),
    size: refs.size,
  });
  return {
    name: remote,
    async index() {
      let out: string;
      try { out = gitText(project, ['ls-remote', remote, `${base}*`]); }
      catch (error) { throw new Error(`Cannot reach the remote "${remote}": ${gitError(error)}. Name another with --remote, or set "remote" in wisdom-team.yaml.`); }
      return indexOf(new Map(out ? out.split('\n').map(line => { const [sha, ref] = line.split('\t'); return [ref, sha] as [string, string]; }) : []));
    },
    async bring(index, items) {
      // Only those the remote has (asking for one it lacks would fail the whole fetch) and this
      // clone does not have in that version.
      const here = listRefs(project, 'refs/wisdom/');
      const wanted = [...new Map(items.filter(item => index.has(item) && here.get(HERE[item.kind](item.id)) !== index.get(item))
        .map(item => [HERE[item.kind](item.id), `+${there(item)}:${HERE[item.kind](item.id)}`])).values()];
      if (wanted.length) git(project, ['fetch', '--no-tags', '--no-prune', '--quiet', '--stdin', remote], { input: wanted.join('\n') + '\n' });
      return wanted.length;
    },
    async bringAll(index, kinds) {
      const specs = kinds.flatMap(kind => kind === 'deleted'
        ? (index.ids('deleted').length ? [`+${base}deleted:${HERE.deleted('')}`] : [])
        : index.ids(kind).length ? [`+${base}${FOLDER[kind]}*:${HERE[kind]('')}*`] : []);
      if (specs.length) git(project, ['fetch', '--no-tags', '--no-prune', '--quiet', remote, ...specs]);
    },
    async send(put, remove = []) {
      const specs = [...put.map((item: Versioned) => `${item.version}:${there(item)}`), ...remove.map(item => `:${there(item)}`)];
      if (!specs.length) return;
      try { git(project, ['push', '--quiet', '--no-verify', remote, ...specs]); }
      catch (error) { throw new SendFailed(gitError(error)); }
    },
  };
}
