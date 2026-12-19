'use client';

import type { Session } from '@/lib/api';
import { HarnessIcon, SessionFacts, StatusDot, since } from './bits';

/** The sessions, newest first. With `picked`, a row is ticked or unticked instead of opened, so
 * several can be deleted at once; a session still recording cannot be ticked (it cannot be deleted). */
export function SessionList({ sessions, titles, selected, onSelect, picked, onPick }: { sessions: Session[]; titles: Map<string, string>;
  selected?: string; onSelect: (id: string) => void; picked?: Set<string>; onPick?: (id: string) => void }) {
  if (!sessions.length) return <div className="empty small">No sessions for this filter.</div>;
  return (
    <ul className="sessions">
      {sessions.map(session => {
        const recording = session.status === 'recording';
        const ticked = picked?.has(session.captureId) ?? false;
        const label = titles.get(session.captureId) ?? session.captureId;
        return (
          <li key={session.captureId}>
            <button className={[picked ? 'session picking' : 'session', !picked && session.captureId === selected ? 'on' : '', ticked ? 'ticked' : ''].filter(Boolean).join(' ')}
              disabled={!!picked && recording} title={picked && recording ? 'Still recording: it can be deleted once it ends' : undefined}
              aria-pressed={picked ? ticked : undefined} aria-label={picked ? `${ticked ? 'Untick' : 'Tick'} ${label}` : undefined}
              onClick={() => picked ? onPick?.(session.captureId) : onSelect(session.captureId)}>
              <div className="row">
                {picked && <input type="checkbox" className="pick" checked={ticked} disabled={recording} readOnly tabIndex={-1} aria-hidden />}
                <HarnessIcon harness={session.harness} size="small" />
                <SessionTitle session={session} titles={titles} />
                <StatusDot status={session.status} />
                <span className="muted small">{since(session.lastObservedAt)}</span>
              </div>
              <SessionFacts session={session} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** A session reads as its first prompt; the ID stays available on hover. */
export function SessionTitle({ session, titles }: { session: Session; titles: Map<string, string> }) {
  const title = titles.get(session.captureId);
  return <span className={title ? 'session-title' : 'session-title muted'} title={session.captureId}>
    {title ?? (session.requests ? session.captureId.slice(0, 8) : 'No prompts recorded')}</span>;
}
