// Sample data for the Commits app while developing it: the test repository (test/visualizer-fixture.ts)
// built into visualizer/public/data, where `npm run commits:dev` serves it. Run after `npm run build`.
// `node scripts/commits-sample.mjs local` builds it as local mode.
import { fixture, input } from '../dist/test/visualizer-fixture.js';
import { buildData, writeData } from '../dist/src/visualizer/build.js';

const mode = process.argv[2] === 'local' ? 'local' : 'team';
const base = input(fixture().dir, mode);
// Made-up turns, so the panel's chat view has something to show: each turn edits the file its
// commit names (s1's turn 1 is cited by several fixture commits, as the records say).
const requests = ['Make the change in the file', 'Run the tests', 'Tidy up and commit'];
const turns = id => requests.map((request, k) => {
  const at = `2026-11-20T09:${String(10 + k * 5).padStart(2, '0')}:00Z`, turn = k + 1;
  return { turn, at, request, items: () => [
    { kind: 'thinking', id: `${id}-${turn}-th`, at, text: { text: 'Look at the file first, then edit one line.' }, durationMs: 1800 },
    turn === 2
      ? { kind: 'tool', id: `${id}-${turn}-b`, at, toolCallId: `b${turn}`, name: 'Bash', input: { text: JSON.stringify({ command: 'npm test' }) },
        output: { text: '✔ 23 tests\n23 pass, 0 fail' }, status: 'ok', durationMs: 4200, changes: [] }
      : { kind: 'tool', id: `${id}-${turn}-e`, at, toolCallId: `e${turn}`, name: 'Edit', input: { text: JSON.stringify({ file_path: `${id}.txt` }) },
        output: { text: 'ok' }, status: 'ok', durationMs: 90,
        changes: [{ kind: 'change', id: `${id}-${turn}-c`, at, path: `${id}.txt`, operation: 'modify', attribution: 'observed-during-tool',
          patch: { text: `@@ -1 +1 @@\n-old line\n+new line from turn ${turn}` } }] },
    { kind: 'text', id: `${id}-${turn}-r`, at, source: 'transcript', text: { text: turn === 2 ? 'All **23 tests** pass.' : `Done: \`${id}.txt\` is updated.` } },
  ] };
});
const evidence = { ...base.evidence, turns: id => id === 'sX' ? [] : turns(id), version: () => 'sample-1' };
// What GitHub would say in team mode, so the Pull requests tab has rows: the fixture's pull
// requests, one closed without merging, and two the build has no page for (newer, and a fork's).
const ago = days => new Date(Date.now() - days * 86_400_000).toISOString();
const pr = (number, title, author, branch, state, days, extra = {}) => ({ number, title, author, branch, state, fork: false,
  updatedAt: ago(days), ...(state === 'open' ? {} : { closedAt: ago(days) }), ...(state === 'merged' ? { mergedAt: ago(days) } : {}), ...extra });
const open = [pr(130, 'Exponential backoff for retries', 'leepark', 'feat/x', 'open', 0.02), pr(133, 'Rate-limit the login route', 'sokafor', 'feat/rate-limit', 'open', 0.01),
  pr(131, 'Fix a typo in the README', 'outside-dev', 'patch-1', 'open', 3, { fork: true })];
const closed = [pr(124, 'Healthcheck endpoint', 'leepark', 'feat/healthz', 'merged', 2), pr(127, 'Try a new logger', 'sokafor', 'try/logger', 'closed', 5),
  pr(121, 'Bump express to 5.1', 'mayachen', 'chore/express-5', 'merged', 9)];
const issue = (number, title, state = 'open') => ({ number, title, state });
const github = mode === 'team' ? { pulls: new Map([...open, ...closed].map(p => [p.number, p])), open, closed,
  issues: new Map([[130, [issue(119, 'Retries hammer the API')]], [133, [issue(119, 'Retries hammer the API'), issue(128, 'Brute force on /login')]],
    [124, [issue(110, 'Health endpoint for the load balancer', 'closed')]], [127, []], [121, []], [131, []]]),
  loginBySha: new Map(), loginByEmail: new Map(), warnings: [] } : undefined;
const build = { ...base, evidence, repository: 'acme/app', ...(github ? { github } : {}) };
const { manifest } = writeData(new URL('../visualizer/public/data', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), build, buildData(build));
console.log(`Sample data (${mode} mode): ${Object.keys(manifest.files).length} files in visualizer/public/data`);
