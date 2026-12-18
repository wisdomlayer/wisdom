/** test-failures: a test run's output without the lines that only report a passing test. Every
 * other line stays: failures with their stack traces, the summary, anything it does not know.
 * It knows node:test, TAP, Jest, Vitest, Mocha and pytest's ways of saying a test passed. A run
 * it would shorten by less than its own label costs is left alone.
 *
 * An output is plain text (Pi, Codex) or JSON whose text fields hold the run (Claude Code's
 * `stdout` and `stderr`); in JSON, each text field is filtered and the JSON is written back as
 * the ledger writes it. */
import type { Filter } from '../types.js';

const PASSING = [
  /^\s*✔ /,                          // node:test spec, Mocha
  /^\s*✓ /,                          // Jest, Vitest
  /^\s*ok \d+ /,                     // TAP (node:test --test-reporter=tap)
  /^\s*PASS\s+\S/,                   // Jest per file
  /^\S+::\S.* PASSED(?:\s+\[\s*\d+%\])?\s*$/,  // pytest -v
];
/** Below this many lines a test run is already cheap to read. */
const MIN_LINES = 20;
/** Leaving out less than this costs more than it saves: the label line is about 90 characters. */
const MIN_SAVED = 200;

/** The text without passing lines, and how many it left out. */
function passingOut(text: string): { text: string; left: number; lines: number } {
  const lines = text.split('\n');
  const kept = lines.filter(line => !PASSING.some(pattern => pattern.test(line)));
  return { text: kept.join('\n'), left: lines.length - kept.length, lines: lines.length };
}

function filterText(text: string): { text: string; left: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    let left = 0, lines = 0;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') { out[key] = value; continue; }
      const done = passingOut(value);
      out[key] = done.text; left += done.left; lines += done.lines;
    }
    return lines < MIN_LINES || !left ? { text, left: 0 } : { text: JSON.stringify(out, null, 2), left };
  }
  const done = passingOut(text);
  return done.lines < MIN_LINES ? { text, left: 0 } : done;
}

const filter: Filter = {
  name: 'test-failures',
  applies: item => item.kind === 'toolCall' && !!item.output,
  filter(item) {
    if (item.kind !== 'toolCall' || !item.output) return { item, left: '' };
    const { text, left } = filterText(item.output.text);
    if (!left || item.output.text.length - text.length < MIN_SAVED) return { item, left: '' };
    return { item: { ...item, output: { ...item.output, text } }, left: `${left} passing test ${left === 1 ? 'line' : 'lines'}` };
  },
};
export default filter;
