# Reading a session from another program

`@wisdomlayer/wisdom/read` gives a Node.js program the text `wisdom glance` and `wisdom open` print, from a share file it holds: a page that shows shared sessions, say, or a script that checks them. It needs Node.js 24 or newer, and no project, daemon or `.wisdom/` folder.

```ts
import fs from 'node:fs';
import { openSession, answer } from '@wisdomlayer/wisdom/read';

const session = openSession(fs.readFileSync('maya.wisdom-share'), { name: 'maya-login-fix' });
console.log(await answer(session, { glance: true }));
console.log(await answer(session, { open: 't3' }));
session.close();
```

A share file is what `wisdom share` writes (see [usage](usage.md)).

## `openSession(bytes, { name, session })`

Checks the file and holds the session in memory until `close()`. It throws, with a message to show, when the file is damaged, incomplete, of a format this version does not read, or not a share file.

- `name`: what replies call the session where they say how to go on reading. Give the name your program takes for it. Left out, it is the session ID.
- `session`: which one, by its ID, when the file holds several.

This is the slow step, and nothing else runs in the process meanwhile. Open once, answer many times, and close when done. A 6.5 MB file (93 turns) took 0.8 seconds to open and about 100 MB of memory while open, since share files are compressed; each answer then took 20 to 60 ms. A program that takes files from people it does not know should limit their size first, for the same reason.

## `answer(session, request, { filters })`

| Request | Reply |
| --- | --- |
| `{ glance: true }` | The shape of the session, one entry per turn |
| `{ open: 't3' }` | A turn, or any other position: `t3/c2`, `a1`, `outside` |

`from` and `at` work as in every other read, and a long reply ends with the exact request that continues it, which can be sent back as it is. A request that is not valid, or a position that is not there, is an error with a message to show. The words in replies are explained in [vocabulary](vocabulary.md).

### Filters

A [filter](usage.md#filters) shortens one kind of item, and the reply says what it left out. The library looks for none by itself: not in a project, not in a team file. Your program passes the ones it allows, and a request picks from them by name; any other name is an error.

```ts
import { answer, builtInFilters } from '@wisdomlayer/wisdom/read';

await answer(session, { open: 't3', filter: ['test-failures'] }, { filters: builtInFilters });
await answer(session, { open: 't3', raw: true });   // every item whole
```

`builtInFilters` are the ones shipped with Wisdom. Your own is an object `{ name, applies(item), filter(item, { items }) }`, where `filter` returns `{ item, left }`: a changed copy, and in words what was left out. Only bodies can change (`text`, `input`, `output`, `patch`). One that throws, or edits the item it was given, leaves it whole, and the reply says so. A filter is code running in your program: pass only those you trust. To run one on every read, add its name to each request; the reply's continue request then keeps it.

Lists and `--search` are not reads of one session, so the library does not answer them.

## `answerCommit({ glance: true, commit }, source)`

The text of `wisdom glance --commit`: each changed piece, with the recorded steps that made it. It needs no git repository. Your program hands over the records and links it holds:

```ts
import { answerCommit } from '@wisdomlayer/wisdom/read';

await answerCommit({ glance: true, commit: fullHash }, {
  record: async commit => store.get(`records/${commit}`),       // record.json, or undefined
  link: async commit => store.get(`links/${commit}`),           // link.json, or undefined
  session: async (id, recorder) => open.get(`${recorder}/${id}`), // an opened session, or undefined
});
```

- `record` and `link` give the JSON as it was stored (text, bytes, or already read). They are asked for the commit, then for the commits its links lead to: a squash merge finds the records of the work it came from ([commit links](team.md#commit-links)).
- `session` is optional. With it, each cited step is checked against its session, and a step that changed since is marked. Steps whose session is not given are counted in the reply as not checked.

Nothing is guessed. Three things need the repository, and the reply says so where they matter:

- **No record:** `no record of this commit was given, so what made it is not known here`. In a project, Wisdom would work it out from the recordings.
- **Whether a rewrite edited the change:** told when both commits' records hold the change's fingerprint (`patchId`), else `not known here`.
- **Records named only in the commit's message** (`Wisdom-Record:` lines) are not looked for; the reply's last lines say this.

`commit` is the full hash. A long reply ends with the request for the rest, as `answer`'s does, but it is not pinned to a version: a record replaced between two pages can shift them.

## What stays the same

What `/read` exports, with its types, and the share file are the contract. How Wisdom stores sessions is private and changes between versions: nothing else in the package can be imported. The reply is text made for people and agents to read; its wording can improve, so do not parse it.

The library writes no files, starts no process for these reads, and sends nothing anywhere. A share file is not redacted by reading it: whoever can call `answer` sees everything in the file.
