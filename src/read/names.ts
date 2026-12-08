/** How a session is named everywhere a person or an agent types one (glance, open, handoff, ask,
 * export): its full ID, or any start of it of 8 characters or more, as git takes a short hash.
 * Full IDs are the identity. Codex and Pi IDs are UUID v7, whose first 8 characters are a
 * timestamp that moves about every 65 seconds, so sessions started in the same minute (here or
 * on a teammate's machine) share them. A short form that fits several sessions is refused, never
 * guessed between: the error lists them, so one can be picked. */

export interface Named {
  captureId: string;
  harness: string;
  startedAt?: string;
  /** Where this one comes from, as the error says it: yours, shared with you, fetched for a commit. */
  origin?: string;
}

/** Does `ref` name this ID: the ID itself, or a start of it of 8 characters or more? */
export const names = (id: string, ref: string): boolean => id === ref || (ref.length >= 8 && id.startsWith(ref));

/** The session `ref` names among `candidates`, or undefined when none does. Several candidates may
 * hold one ID (a recording and copies of it); the first one listed is returned, so the caller puts
 * the one that should win first. Two different IDs starting the same way are refused. */
export function nameOne<T extends Named>(ref: string, candidates: T[]): T | undefined {
  const exact = candidates.find(candidate => candidate.captureId === ref);
  if (exact) return exact;
  const firsts = new Map<string, T>();
  for (const candidate of candidates) if (names(candidate.captureId, ref) && !firsts.has(candidate.captureId)) firsts.set(candidate.captureId, candidate);
  if (firsts.size > 1) throw new Error(ambiguous(ref, [...firsts.values()]));
  return firsts.values().next().value;
}

function ambiguous(ref: string, matches: Named[]): string {
  const minute = (iso?: string) => iso ? `${iso.slice(0, 16).replace('T', ' ')}Z` : '';
  const sorted = [...matches].sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
  return [`"${ref}" matches ${matches.length} sessions; give more of the ID:`,
    ...sorted.map(m => `  ${[m.captureId, m.harness, minute(m.startedAt), m.origin].filter(Boolean).join('  ')}`)].join('\n');
}
