import { joinSegments, type JoinedSession, type LogState, type SessionKey } from './segment.js';

/** A point on a session's log (design policy 10.12): a push, a share up to tN, a commit's
 * state, where a clone began. It names the segment the state ends with, and, so a reader can
 * check it without trusting the store, how far that state goes: its last record, its
 * transcript bytes and its turns. A marker never moves; what lies before it never changes.
 */
export interface Marker {
  session: SessionKey;
  /** The hash of the state's last segment. */
  segment: string;
  /** The state's last record. */
  seq: number;
  /** Bytes of the transcript the state holds. */
  transcript: number;
  /** Turns the state holds: "up to t<turn>". */
  turn: number;
}

/** The marker at the end of a chain, from the side that cut it. */
export function markAt(state: LogState): Marker {
  if (!state.head) throw new Error('Nothing to mark: the log has no segment yet.');
  return { session: state.session, segment: state.head, seq: state.seq, transcript: state.transcript, turn: state.turns };
}

/** The marker at the end of a joined chain, from the side that read it. */
export function markOf(joined: JoinedSession): Marker {
  return { session: joined.session, segment: joined.head, seq: joined.records.at(-1)?.seq ?? 0, transcript: joined.nativeBytes, turn: joined.turns };
}

/** The session up to a marker, and nothing after it: the chain joined up to the marker's
 * segment, checked against what the marker says that state holds. */
export function joinUpTo(texts: string[], marker: Marker): JoinedSession {
  const joined = joinSegments(texts, marker.segment);
  const found = markOf(joined);
  if (found.session.captureId !== marker.session.captureId || found.session.recorder !== marker.session.recorder) throw new Error('This marker is on another session\'s log.');
  if (found.seq !== marker.seq || found.transcript !== marker.transcript || found.turn !== marker.turn) {
    throw new Error(`The state at ${marker.segment.slice(0, 12)} holds up to t${found.turn} (record ${found.seq}, ${found.transcript} bytes), not what its marker says.`);
  }
  return joined;
}
