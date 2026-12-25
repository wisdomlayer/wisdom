/** What a client of the daemon needs: its contract's number and how to reach it. Apart from the
 * daemon, so a hook or a command that only sends a request does not load all the daemon runs. */
export interface Connection { url: string; token: string; pid: number }

/** Bumped when the daemon's contract changes (capture opening or reading). A daemon
 * started from an older build keeps running old code in memory, so clients check this.
 */
// 11: hook events may carry a handoff, and the export view exists.
// 12: /import, and the shared and transcript views.
// 13: the markdown view.
// 15: /delete, /storage, /doctor and /repair.
// 16: glance with commit.
// 17: /team; commit records.
// 18: /guide removed: guides are written by the git hooks.
// 19: /resolve finds the session that took a handoff.
// 20: glance with search, file and since.
export const CAPTURE_API = 20;
