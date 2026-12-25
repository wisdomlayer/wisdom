import fs from 'node:fs';

/** An optional package beside this one that can add team stores, read filters and one command
 * group (add-on.ts). */
export const ADD_ON = '@wisdomlayer/enterprise';

/** This Wisdom's version, from its package.json. */
export function wisdomVersion(): string {
  return JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
}
