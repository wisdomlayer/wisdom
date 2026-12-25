import fs from 'node:fs';

/** This Wisdom's version, from its package.json. */
export function wisdomVersion(): string {
  return JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
}
