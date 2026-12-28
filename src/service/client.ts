import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { CAPTURE_API, type Connection } from './contract.js';
import { spoolDir } from '../core/paths.js';
import type { Handoff, HookEvent } from '../core/schema.js';

export function connectionAt(dataDir: string): Connection {
  const file = path.join(dataDir, 'daemon.json');
  if (!fs.existsSync(file)) throw new Error('Wisdom daemon is not running. Run: wisdom daemon start');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** How long a search may take: the first one after a start builds its index from every session. */
export const SEARCH_WAIT = 10 * 60_000;

export async function call(connection: Connection, route: string, input?: unknown, timeoutMs = 30000): Promise<any> {
  let response: Response | undefined;
  for (let attempt = 0; !response; attempt++) {
    try {
      response = await fetch(connection.url + route, {
        method: input === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
        body: input === undefined ? undefined : JSON.stringify(input),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error: any) {
      if (error?.name === 'TimeoutError') throw error;
      // A kept-alive connection the daemon closed while it was busy fails before any answer;
      // the request never reached it, so sending it again on a new connection is safe.
      const code = error?.cause?.code;
      if (attempt === 0 && (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')) continue;
      throw new Error(`Wisdom daemon is not answering at ${connection.url}. Run: wisdom daemon start`);
    }
  }
  // Each daemon makes a new token when it starts, and only it writes daemon.json. A refused token
  // means this daemon.json is from an earlier run that ended without removing it, and another
  // project's daemon has since taken its port: this project's daemon is not running.
  if (response.status === 401) throw new Error(`Wisdom daemon is not answering at ${connection.url}; another process holds that address. Run: wisdom daemon start`);
  const result = await response.json() as any;
  if (!response.ok) throw new Error(result.error ?? `Daemon returned HTTP ${response.status}`);
  return result;
}

/** The handoff `wisdom handoff` set on this harness process, if any. A value that does not
 * parse is ignored: recording never depends on it. Checked by hand, as the daemon checks it again:
 * every hook loads this file, on every tool call, and zod alone takes about 110 ms to load.
 */
export function handoffFromEnv(env: NodeJS.ProcessEnv = process.env): { handoff: Handoff } | {} {
  try {
    const { id, from } = JSON.parse(env.WISDOM_HANDOFF || '{}');
    return typeof id === 'string' && id && typeof from === 'string' && from ? { handoff: { id, from } } : {};
  } catch { return {}; }
}

/** How every hook reports. Live when the daemon answers; otherwise the event is kept in
 * the spool and the daemon is started, so nothing waits on Wisdom and nothing is lost.
 * A spooled event that was in fact recorded is recognized by its observation ID.
 * `spooled` is the reason, for the hook to warn. A daemon that was only down and is now
 * started needs nothing from the person, so then there is none; the record still marks the
 * event delivered late. A daemon that refused the event, was too slow, or could not be
 * started still warns.
 */
export async function deliver(dataDir: string, event: HookEvent, timeoutMs = 10000): Promise<{ spooled?: string }> {
  try { await call(connectionAt(dataDir), '/observe', event, timeoutMs); return {}; }
  catch (error) {
    spool(dataDir, event);
    const reason = error instanceof Error ? error.message : String(error);
    const down = /daemon is not (answering|running)/.test(reason);
    // Not started: the spool waits for the next start.
    const started = await ensureDaemon(dataDir).then(() => true, () => false);
    return down && started ? {} : { spooled: reason };
  }
}

/** One file per event, named so that a session's events sort in the order they were kept. */
export function spool(dataDir: string, event: HookEvent): void {
  const session = /^[A-Za-z0-9_-]+$/.test(event.observation.sessionId) ? event.observation.sessionId : '_unnamed';
  const folder = path.join(spoolDir(dataDir), event.harness, session);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${String(Date.now()).padStart(15, '0')}-${process.hrtime.bigint()}-${randomUUID()}`);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ ...event, late: { spooledAt: new Date().toISOString() } }));
  fs.renameSync(file + '.tmp', file + '.json');
}

/** Start the daemon so it outlives whatever started it. On Windows a child of Node inherits
 * every inheritable handle, including a hook's output pipe: Codex then waits for that pipe
 * until its hook timeout, and kills the child. Measured with real Codex hooks on 0.164:
 * `spawn` and `cmd /c start` hang and die; `Start-Process` returns at once and survives.
 *
 * `logFile` collects the process's output through cmd's `>>`, which holds the file open for
 * the process's whole life, and a second cmd cannot open it meanwhile: that cmd fails silently
 * and never starts its process. So only a process that runs alone (the daemon) gets one; commit
 * jobs, which can overlap, pass none and write their own log (githooks.ts).
 */
export function startDetached(args: string[], logFile?: string): void {
  if (process.platform === 'win32') {
    const quoted = args.map(arg => `"${arg}"`).join(' ');
    const script = logFile === undefined
      ? `Start-Process -WindowStyle Hidden -FilePath '${process.execPath.replaceAll("'", "''")}' -ArgumentList '${quoted.replaceAll("'", "''")}'`
      : `Start-Process -WindowStyle Hidden -FilePath $env:ComSpec -ArgumentList '/d /s /c "${(`"${process.execPath}" ${quoted} >> "${logFile}" 2>&1`).replaceAll("'", "''")}"'`;
    const started = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    if (started.status !== 0) throw new Error(`Could not start a Wisdom background process (${started.stderr || started.error}). A sandboxed agent may not be allowed to; run wisdom daemon start outside the sandbox.`);
    return;
  }
  if (logFile === undefined) { spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref(); return; }
  const log = fs.openSync(logFile, 'a');
  spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] }).unref();
  fs.closeSync(log);
}

export async function ensureDaemon(dataDir: string, port?: number, dashboard = true): Promise<Connection> {
  const connect = async (): Promise<{ connection: Connection; health: any } | undefined> => {
    try { const connection = connectionAt(dataDir); return { connection, health: await call(connection, '/health') }; }
    catch { return undefined; }
  };
  const existing = await connect();
  if (existing) {
    const running = Number(existing.health.captureApi);
    // Either side can be the older one: a daemon left running after an upgrade, or an older
    // `wisdom` command (a global install) next to a daemon started from a newer build.
    if (running < CAPTURE_API) throw new Error(`The running Wisdom daemon (PID ${existing.connection.pid}) is from an older build. `
      + 'Stop it with `wisdom daemon stop` (any active recording becomes interrupted), then retry.');
    if (running !== CAPTURE_API) throw new Error(`This wisdom command (${fileURLToPath(new URL('../cli.js', import.meta.url))}) is older than the running daemon `
      + `(PID ${existing.connection.pid}). Use the copy that started the daemon, or update this one: npm install -g @wisdomlayer/wisdom@latest`);
    return existing.connection;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  startDetached([fileURLToPath(new URL('../cli.js', import.meta.url)), 'daemon', 'run', '--data', dataDir,
    ...(port === undefined ? [] : ['--port', String(port)]), ...(dashboard ? [] : ['--no-dashboard'])], path.join(dataDir, 'daemon.log'));
  for (let attempt = 0; attempt < 100; attempt++) {
    const started = await connect();
    if (started) return started.connection;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Daemon did not start. Read ${path.join(dataDir, 'daemon.log')}`);
}
