import path from 'node:path';
import { ledger } from '../read/discovery.js';
import { items, notReadLine, PLAIN_MARK, plainItems, plainSummary, sessionItems, turnItems } from './plain.js';
import { lastPoint, type CommitRecord, type IgnoredSession } from './commits.js';
import { forRecord, type Lookup } from '../storage/store.js';
import { setSetting, settingsOrDefaults } from '../core/settings.js';
import { ignoreSettingsFile } from '../setup/connect.js';

/** Commit guides: a short account of a commit for the people who review it, written after the
 * commit by a cheap model, or by Wisdom without one (see writer.ts, plain.ts), and checked
 * here. A guide is derived, never evidence. The check proves it covers every item and that
 * every citation names a real step; it cannot prove the explanation is right, and the reader
 * is told so.
 */

export const citation = /\[((?:t|a)\d+(?:\/c\d+)?|outside) ([A-Za-z0-9._-]{8,})\]/g;
export { items, problemSummary, type Item } from './plain.js';
const call = /\[((?:t|a)\d+)\/c\d+ ([A-Za-z0-9._-]{8,})\]/g;
/** A model's citations of single calls, as citations of their turns: a guide points to turns. */
export const citeTurns = (text: string) => text.replace(call, '[$1 $2]');

/** Each item's paragraph: the lines under its `- key` line, up to the next item or heading. */
function paragraphs(text: string, keys: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const key = keys.find(k => lines[i] === `- ${k}` || lines[i].startsWith(`- ${k} · `));
    if (!key) continue;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && !/^(- |#)/.test(lines[j]); j++) body.push(lines[j]);
    result.set(key, body.join('\n').trim());
  }
  return result;
}

/** What is wrong with a guide: a missing summary or item, an item with nothing under it, a citation
 * of a single call, a citation of a session the guide leaves out or a missing "Not read" line for
 * one (Wisdom's own count, never the reason's words, which a push may redact), a citation that names no real step, a citation of a session the commit does not carry (its
 * reviewers may not have it), or of a turn after the commit's last point in that session. Empty when it passes.
 * A guide written before 0.11 is checked as it was: one item per turn ("## Turns"), or, before 0.6.2,
 * one per piece ("## Items"). */
export function checkGuide(text: string, record: CommitRecord, lookup: Lookup, allIds: () => string[],
  ignored: IgnoredSession[] = record.guide?.ignored ?? []): string[] {
  const problems: string[] = [];
  const stores = forRecord(lookup, record);
  const summary = /## Summary\r?\n([\s\S]*?)(?=\r?\n## |$)/.exec(text)?.[1].trim();
  if (!summary) problems.push('There is no summary under "## Summary".');
  const has = (heading: string) => new RegExp(`^## ${heading}\\s*$`, 'm').test(text);
  const old = !ignored.length && has('Items') && !has('Turns') && !has('Sessions');
  const list = old ? items(record) : has('Turns') && !has('Sessions') ? turnItems(record, ignored) : sessionItems(record, ignored);
  const answers = paragraphs(text, list.map(item => item.key));
  for (const item of list) {
    const answer = answers.get(item.key);
    if (answer === undefined) { problems.push(`The item "- ${item.key}" is missing.`); continue; }
    if (!answer) { problems.push(`${item.key}: nothing is written for it.`); continue; }
    if (old && item.recorded && !/^skip:/i.test(answer) && !answer.match(citation)) problems.push(`${item.key}: made by a recorded step, but cites none.`);
  }
  // Wisdom's own section: its reasons are the person's words, so nothing in them is a citation.
  const section = /^## Not read\s*$[^]*?(?=^## |$(?![^]))/m.exec(text)?.[0] ?? '';
  const unread = section.split(/\r?\n/);
  for (const { session } of ignored) {
    const line = notReadLine(record, session);
    if (!unread.some(given => given.startsWith(`${line} · "`))) problems.push(`The line "${line}" is missing under "## Not read".`);
  }
  for (const [whole, position, prefix] of (ignored.length ? text.replace(section, () => '') : text).matchAll(citation)) {
    if (!old && position.includes('/')) { problems.push(`${whole}: a guide cites turns, not single calls.`); continue; }
    // The commit's own sessions first, so the answer is the same on every machine.
    const matching = (all: string[]) => all.filter(candidate => candidate === prefix || candidate.startsWith(prefix));
    const own = matching(record.sessions.map(s => s.id));
    const ids = own.length ? own : matching(allIds());
    if (ids.length !== 1) { problems.push(`${whole}: ${ids.length ? 'more than one session starts with' : 'no session starts with'} ${prefix}.`); continue; }
    if (ignored.some(entry => entry.session === ids[0])) { problems.push(`${whole}: session ${prefix} is left out of this guide.`); continue; }
    const store = stores(ids[0]);
    try { if (!store) throw new Error('session not available'); ledger(store, { capture: ids[0], open: position }); }
    catch (error) { problems.push(`${whole}: ${error instanceof Error ? error.message : error}`); continue; }
    const session = record.sessions.find(s => s.id === ids[0]);
    if (!session) { problems.push(`${whole}: session ${prefix} did not make any of this commit, so it is not sent with it and reviewers may not have it.`); continue; }
    const turn = Number(/^t(\d+)/.exec(position)?.[1]), point = session.turns && lastPoint(session);
    if (turn && point && turn > point) problems.push(`${whole}: after this commit's last point in that session (t${point}).`);
  }
  return problems;
}

/** A model's guide with every item it left out or left empty filled from the plain guide, each
 * marked PLAIN_MARK. The model's own items, summary and closing sections stay as written; a summary
 * it left out is the plain one. A big commit's writer runs out of room before the end of the list,
 * and its guide then covers every session instead of failing for the ones it never reached. The "Not
 * read" section is Wisdom's alone, so one the model wrote is dropped. `filled` 0 and no such
 * section: the text is returned as it was. */
export function fillFromPlain(given: string, record: CommitRecord, ignored: IgnoredSession[] = []): { text: string; filled: number; items: number } {
  const text = given.replace(/^## Not read[ \t]*$[^]*?(?=^## |$(?![^]))/m, '');
  const list = sessionItems(record, ignored);
  const lines = text.replace(/\s+$/, '').split(/\r?\n/);
  const written = paragraphs(text, list.map(item => item.key));
  const missing = list.filter(item => !written.get(item.key));
  const listAt = lines.findIndex(line => /^## Sessions\s*$/.test(line));
  if (!missing.length && listAt >= 0) return { text, filled: 0, items: list.length };
  const restAt = lines.findIndex((line, k) => /^## /.test(line) && (listAt >= 0 ? k > listAt : !/^## Summary\s*$/.test(line)));
  let head = listAt >= 0 ? lines.slice(0, listAt) : restAt >= 0 ? lines.slice(0, restAt) : lines;
  if (!/## Summary\r?\n\s*\S/.test(head.join('\n'))) head = ['## Summary', plainSummary(record), ''];
  // The model's own lines for an item: its `- key` line and the paragraph under it, as written.
  const own = (key: string) => {
    const start = lines.findIndex((line, k) => (listAt < 0 || k > listAt) && (line === `- ${key}` || line.startsWith(`- ${key} · `)));
    let end = start + 1;
    while (end < lines.length && !/^(- |#)/.test(lines[end])) end++;
    return lines.slice(start, end);
  };
  const plain = plainItems(record, ignored);
  const body: string[] = [];
  for (const item of list) {
    if (!missing.includes(item)) { body.push(...own(item.key)); continue; }
    const [first, ...paragraph] = plain.get(item.key)!;
    body.push(first, ...paragraph.map((line, k) => k ? line : `  ${PLAIN_MARK} ${line.trim()}`));
  }
  const rest = restAt >= 0 ? lines.slice(restAt) : [];
  while (head.length && !head[head.length - 1].trim()) head = head.slice(0, -1);
  return { text: [...head, '', '## Sessions', ...body, ...(rest.length ? ['', ...rest] : [])].join('\n') + '\n',
    filled: missing.length, items: list.length };
}

// ---------- the person's own switch ----------

/** Every commit with agent work has a guide: plain, from the record (plain.ts), unless a model writes
 * this person's (`guides.useModel` in wisdom.yaml, `wisdom guide model on`; policy 6.4). Off by
 * default, so a push never waits for a model. In local mode, enabling it also installs the one
 * post-commit hook that starts the writer. Before 0.6.2 the setting was `guides.on`, still read. */
export function modelOn(dataDir: string): boolean {
  const guides = settingsOrDefaults(path.dirname(path.resolve(dataDir))).guides;
  return guides?.useModel ?? guides?.on ?? false;
}

/** The switch goes in wisdom.yaml (`guides.useModel`), keeping the rest of the file. */
export function setModel(dataDir: string, on: boolean): void {
  const project = path.dirname(path.resolve(dataDir));
  // In a project set up before wisdom.yaml existed, this may be the file's first write: git ignores it first.
  ignoreSettingsFile(project);
  setSetting(project, ['guides', 'useModel'], on);
}
