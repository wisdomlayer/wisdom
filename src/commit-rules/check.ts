/** What the team check (`wisdom team check --range`) says about one record of a commit
 * (policy 11.6): the rule alone. `prCheck` (team/team.ts) finds the records a commit stands on,
 * asks the remote which sessions it holds, and writes the lines around this. */
import { agentWork, type CommitRecord } from '../team/commits.js';
import { plainWritten } from '../team/writer.js';
import { problemSummary } from '../team/plain.js';
import { passed } from './records.js';

export interface CheckContext {
  /** Whether the remote holds this recorder's session. */
  sessionOnRemote(recorder: string, id: string): boolean;
  /** The team file's `requireGuides`: a guide for agent work unless it is false. */
  requireGuides: boolean;
  /** The remote's name, for the words. */
  remote: string;
}

export interface Checked {
  problems: string[];
  /** Who wrote the passing guide, when there is one for agent work. */
  guide?: 'model' | 'plain';
  /** The line under the commit, indented. */
  line: string;
}

/** One record, checked for the commit `sha` (the record may be an older commit's it came from). */
export function checkRecord(record: CommitRecord, sha: string, context: CheckContext): Checked {
  const agent = agentWork(record);
  const missing = record.sessions.filter(s => s.recorder && !context.sessionOnRemote(s.recorder, s.id)).map(s => s.id);
  // The guide to write is the older commit's: the commit checked may have no agent work of its own.
  const of = record.commit.sha === sha ? '' : `, in ${record.commit.sha.slice(0, 12)}, which it came from`;
  const problems = [
    ...(agent && !record.guide && context.requireGuides ? [`agent work without a guide${record.guideMissing ? ` (${record.guideMissing})` : ''}${of}`] : []),
    ...(agent && record.guide?.problems.length ? [`the guide did not pass its check: ${problemSummary(record.guide.problems)}${of}`] : []),
    ...missing.map(id => `session ${id.slice(0, 8)} is not on ${context.remote}`),
  ];
  const guide = agent && record.guide && passed(record.guide) ? plainWritten(record.guide) ? 'plain' as const : 'model' as const : undefined;
  const line = `    ${problems.length ? problems.join(' · ') : [agent ? 'agent work' : 'no agent work recorded', record.guide ? `guide by ${record.guide.writer}` : '', `${record.sessions.length} sessions`].filter(Boolean).join(' · ')}`;
  return { problems, ...(guide ? { guide } : {}), line };
}
