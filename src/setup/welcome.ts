import fs from 'node:fs';
import path from 'node:path';
import { call } from '../service/client.js';
import { CAPTURE_API, type Connection } from '../service/contract.js';
import { findDataDir } from '../core/paths.js';
import { hookState } from '../harnesses/launch.js';
import { readPolicy } from '../team/gitrefs.js';
import { wisdomVersion } from '../core/version.js';
import { plain, type Paint } from '../core/style.js';

/** "wisdom" in figlet's ANSI Shadow font, drawn once and kept as text: no 21 MB package to draw it (policy 5.38). */
const BANNER = [
  "██╗    ██╗██╗███████╗██████╗  ██████╗ ███╗   ███╗",
  "██║    ██║██║██╔════╝██╔══██╗██╔═══██╗████╗ ████║",
  "██║ █╗ ██║██║███████╗██║  ██║██║   ██║██╔████╔██║",
  "██║███╗██║██║╚════██║██║  ██║██║   ██║██║╚██╔╝██║",
  "╚███╔███╔╝██║███████║██████╔╝╚██████╔╝██║ ╚═╝ ██║",
  " ╚══╝╚══╝ ╚═╝╚══════╝╚═════╝  ╚═════╝ ╚═╝     ╚═╝",
];
/** A gradient from cyan to blue, one shade per line, in the terminal's own colours. */
const SHADES = ['cyanBright', 'cyanBright', 'cyan', 'cyan', 'blueBright', 'blue'] as const;

const agents = [['claude-code', 'claude'], ['codex', 'codex'], ['pi', 'pi']] as const;

/** What `wisdom` alone prints: where this project stands, and what to run next. Like doctor it
 * changes nothing (it never starts the daemon or repairs a hook), so it is quick (policy 5.38). */
export async function welcome(start: string, dataDir = findDataDir(start), paint: Paint = plain, columns = process.stdout.columns): Promise<string> {
  const row = (name: string, value: string) => `  ${paint('dim', name.padEnd(14))} ${value}`;
  const next = (command: string, what: string) => `    ${paint('bold', command.padEnd(26))} ${paint('dim', what)}`;
  // A terminal too narrow for the banner gets its one-line mark instead.
  const head = columns !== undefined && columns < 52 ? [`  ${paint(['bold', 'cyan'], '◆ wisdom')}`]
    : BANNER.map((line, index) => `  ${paint(SHADES[index]!, line)}`);
  const lines = ['', ...head, `  Your agents can forget. Wisdom remembers.  ${paint('dim', `v${wisdomVersion()}`)}`, ''];
  const end = ['', `  ${paint('dim', 'wisdom --help for every command · wisdom doctor if something looks wrong')}`, ''];
  if (!dataDir) return [...lines, `  Not set up here. Run: ${paint('bold', 'wisdom connect')}`, ...end].join('\n');

  const states = agents.map(([key, name]) => [name, hookState(dataDir, key, 'project')] as const).filter(([, state]) => state !== 'none');
  const broken = states.some(([, state]) => state !== 'current');
  lines.push(row('This project', states.length
    ? `${paint('green', 'connected')} · ${states.map(([name]) => name).join(', ')}${broken ? paint('yellow', ' (a hook needs repair: wisdom doctor)') : ''}`
    : `${paint('yellow', 'not connected')} · Run: ${paint('bold', 'wisdom connect')}`));
  const health = await running(dataDir);
  lines.push(row('Recording', health
    ? `${paint('green', 'running')} · ${health.captures} session${health.captures === 1 ? '' : 's'}`
    : `${paint('dim', 'stopped')} · starts with your next agent or wisdom command`));
  let team = false;
  try { team = !!readPolicy(path.dirname(path.resolve(dataDir))); } catch { /* doctor names a broken team file */ }
  if (team) lines.push(row('Team mode', paint('green', 'on')));

  lines.push('', `  ${paint('bold', 'Next')}`,
    next('wisdom glance', 'your sessions, newest first'),
    next('wisdom view usage', 'the live page in your browser'),
    next('wisdom handoff codex', 'carry this work on in another agent'));
  return [...lines, ...end].join('\n');
}

/** The daemon's health when it runs and answers quickly; it is never started from here. */
async function running(dataDir: string): Promise<{ captures: number } | undefined> {
  let connection: Connection;
  try { connection = JSON.parse(fs.readFileSync(path.join(dataDir, 'daemon.json'), 'utf8')); } catch { return undefined; }
  try {
    const health = await call(connection, '/health', undefined, 1000);
    return health?.captureApi === CAPTURE_API ? health : undefined;
  } catch { return undefined; }
}
