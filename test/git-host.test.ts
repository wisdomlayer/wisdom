/** The git host behind one module (policy 11.6, 11.12; plan, step 8): every question to GitHub goes
 * through src/git-host/, and "may this person read the repository?" gives the same verdict there as
 * in the deployed gate, which ships as one file and so keeps its own copy. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPublicRepository, mayRead } from '../src/git-host/index.js';
import { mayRead as gateMayRead } from '../src/visualizer/gate.js';

const src = fileURLToPath(new URL('../../src/', import.meta.url));

/** A stand-in for GitHub's API (an outside service, policy 1.7): one answer for every question. */
const answering = (status: number, body?: unknown): typeof fetch => (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as typeof fetch;
const down: typeof fetch = (async () => { throw new Error('connect ECONNREFUSED'); }) as typeof fetch;

test('git host: the gate and GitHost give the same verdict on whether a person may read the repository', async () => {
  const cases: [string, typeof fetch, 'yes' | 'no' | 'unknown'][] = [
    ['may pull', answering(200, { permissions: { pull: true } }), 'yes'],
    ['shown, but may not pull', answering(200, { permissions: { pull: false } }), 'no'],
    ['shown with no permissions', answering(200, {}), 'no'],
    ['token no longer good', answering(401), 'no'],
    ['forbidden', answering(403), 'no'],
    ['not shown to this person', answering(404), 'no'],
    ['GitHub failing', answering(502), 'unknown'],
    ['GitHub not reached', down, 'unknown'],
  ];
  for (const [what, ask, verdict] of cases) {
    assert.equal(await mayRead(ask, 'https://api.example', 'acme/app', 't'), verdict, `GitHost: ${what}`);
    assert.equal(await gateMayRead(ask, 'https://api.example', 'acme/app', 't'), verdict, `gate: ${what}`);
  }
});

test('git host: a repository is public only when GitHub says so to anyone', async () => {
  assert.equal(await isPublicRepository('acme/app', answering(200, { private: false })), true);
  assert.equal(await isPublicRepository('acme/app', answering(200, { private: true })), false);
  assert.equal(await isPublicRepository('acme/app', answering(404)), false);
  assert.equal(await isPublicRepository('acme/app', down), false);
});

test('git host: only git-host/ asks GitHub\'s API; the gate and the deployment\'s setup keep their own', () => {
  // The gate ships as one file (it cannot import); the deployment's setup (the GitHub App, its
  // installation, CI secrets) is hosting and CI work, which waits for priorities 7 and 8.
  const allowed = new Set(['visualizer/gate.ts', 'visualizer/deploy.ts']);
  const files = fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts')).map(file => file.replaceAll('\\', '/'));
  const asking = files.filter(file => /api\.github\.com|GITHUB_API_URL|\/repos\/\$\{/.test(fs.readFileSync(path.join(src, file), 'utf8')));
  assert.ok(asking.includes('git-host/github.ts'));
  assert.deepEqual(asking.filter(file => !file.startsWith('git-host/') && !allowed.has(file)), []);
});
