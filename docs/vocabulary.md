# Wisdom vocabulary

The words an agent reads in ledger responses, and the record names behind them.
The ledger is implemented in [src/read/discovery.ts](../src/read/discovery.ts); its request
schema is `ledgerSchema` in [src/core/schema.ts](../src/core/schema.ts).

## Requests

One tool (`ledger` over MCP, `POST /ledger` over HTTP, `glance`/`open` in the CLI), eleven parameters:

| Parameter | Meaning |
| --- | --- |
| `glance: true` | Without `capture`: recorded sessions, newest first, then teammates' sessions imported by hand, each once. Sessions only `wisdom team fetch` brought are one line, `fetched for commits · N teammates' sessions, not listed`: they are read through their commits, or by ID. With `capture`: the session's shape and one entry per turn. |
| `open` | A position, returned whole (see below). |
| `capture` | A session ID, a unique prefix of 8 or more characters, or `latest` (the most recently started session with a turn; if none has one, the most recently started). Required with `open`. Also a share ID (`7f3a91c2`, a session shared with you by hand), or `<recorder>/<session-id>` for a teammate's session a fetch brought. A teammate's plain session ID opens its fetched copy, else the one share of it. A prefix that fits several sessions is refused with one line per match: ID, harness, start, and `yours`, `shared with you` or `fetched for a commit`; a session ID held by several shares, or recorded on two machines, is refused with the names that open each. |
| `commit` | With `glance` and no `capture` (`wisdom glance --commit <commit>`): a git commit in this project (a hash, branch or `HEAD`). Each changed piece of it, with the recorded steps that made it. See [Commits](#commits). |
| `search` | With `glance` and no `capture` (`wisdom glance --search <words>`, repeatable): one to eight phrasings of one question. Turns across sessions that hold the words. See [Search](#search). |
| `file` | With `glance` and no `capture`: only turns that changed this file, or a file in this folder. It matches whole parts of a path: `cli.ts` finds `src/cli.ts`, never `somecli.ts`; `src` finds every file under `src/`. Case and which way the slashes lean do not matter; a full path inside the project is taken from the project's top. Without `search`, all of them, newest first. |
| `since` | With `search` or `file`: only turns from this day on (`YYYY-MM-DD`), from midnight in this machine's time zone. The answer names that moment in UTC: `since 2026-12-01 (from 2026-11-30 18:30Z, midnight here)`. |
| `from` | Line to continue from, as a limited response's last line states. |
| `at` | Read version to pin. Every response states its version. |
| `filter` | With `open` (`--filter NAME`, repeatable): read filters to run, such as `["test-failures"]`. See [filters](usage.md#filters). |
| `raw` | With `open` (`--raw`): every item whole, with no filter, even those `wisdom-team.yaml` switches on. |

Exactly one of `glance` and `open` is sent. Errors say what to send instead.

## Positions

| Position | What it is |
| --- | --- |
| `t3` | Turn 3: the third input the user gave, in recorded order. A subagent's task is not a turn. |
| `t3/c2` | The second tool call of turn 3, in recorded order. Opening it shows its full input and output and its patches, with no de-duplication. |
| `a1` | The first subagent of the capture, numbered by its first recorded evidence. It opens with the same layers as a turn. |
| `a1/c2` | The second tool call of subagent 1. |
| (glance header) | `session <id>` is the harness's own session ID, which names the recording; `resume with: <the agent's own resume command> (in <folder>)` continues it, recording, in a connected project; a session from an earlier version's separate login says `continue with: wisdom handoff <id>` instead. |
| (glance header) | `shared copy from <project>, shared <time> · read-only, as recorded on the sender's machine`: a session imported from a share file. `redacted by sender ×N`: values the sender replaced with `[redacted by sender: <kind>]`. `share 7f3a91c2 · session <id> · yours: …`: a share, with how to remove it. `fetched for a commit · the team's copy of recorder <recorder>'s session, read-only: …`: a session `wisdom team fetch` brought, read through its commits. Their continue requests name the share or fetched session (`7f3a91c2`, `<recorder>/<id>`), so paging stays on it. |
| (glance header) | `cloned from <id> (<harness>) at version N · 12 turns`: this session began as a copy of that one, made by `wisdom clone`. Its first turns happened there and are read there; this session's turns start after them. Record type `session_link`, with a `history-cloned` gap. |
| (glance header) | `continues <id> (<harness>)`: this session was started by `wisdom handoff` or `wisdom ask` to carry on that session's work. `continued after <id> (<harness>) · at t5`: this session was resumed by `handoff` or `ask`, and from t5 it carries on after that session. Record type `session_link`. |
| `outside` | Calls and changes recorded outside any turn (before the first input, or idle edits by other processes). |
| `p1` | A patch, numbered within the response that shows it. It is a label, not an address: open its turn or call. |

Positions are stable at a version: records are append-only, so a number never moves to
other evidence.

What a version pins: every record and position, each session's turns, and which sessions the
session list shows (one begun after that version is not in it). What it does not pin, because it
is not a record: a session's status and end time (`recording`, `closed`) and a commit's guide
(kept in git), both shown as they are now; and shared copies, which have versions of their own.

## Response grammar

| Text | Meaning |
| --- | --- |
| `in` | The user's input, in full. A subagent's input is shown as `task`. `in (from session file)` when no hook reported it and it was read from the harness's own session file. `in (harness notice)` when the harness wrote it to wake the agent, such as a finished background command; the agent's work after it is a turn, but it is not a person's prompt. |
| `out` | In a glance: the start (240 characters, whitespace joined) of the turn's last assistant reply. `(from hook)` when the harness's final-reply hook is the only copy. |
| `reply` | An assistant reply, whole, as recorded. `reply (from hook)` when only the hook has it. |
| `thinking  redacted · 1.1 s` | The harness recorded that thinking happened, not its text (Claude Code omits it; Codex encrypts it). |
| `c1  Edit src/a.ts · ok · 61 ms · → p1` | A call: tool, target, status, duration, the patches observed while it ran, and any subagent it started (`→ a1`). |
| `input and output repeat p1` | The tool's input and output are the change itself (an edit or write), shown once as the patch. Open the call for the raw input and output. |
| `output  file content, N characters` | A successful file read, listed by size. Open the call to read it. |
| `p1  path · modify · +2 −1 · observed during c1` | A patch: path, operation, line counts, attribution. The raw unified diff follows, indented. |
| `change  path · p3 · not made by a recorded tool call` | A change inside a turn with no tool running. |
| `not recorded  …` | A recording gap or a recovery gap, as the recorder logged it. |
| `unreadable  record …` | A stored body could not be read; the reason follows. |
| `filters  test-failures · open t3 --raw for every item whole` | Under an open's first line: the filters that ran on this reply. |
| `filtered by test-failures: 212 passing test lines · open t3/c2 --raw for all` | Under an item a filter changed: what it left out, and the request that shows the item whole. |
| `filter NAME did not run: …` / `filter NAME failed: …; showing it whole` | A filter that was not found, not trusted, or named twice, or that failed on this item: the read goes on with the item whole. |
| `⤷ ` | The continued piece of a line longer than 2,000 characters. |
| `complete · N lines` | The whole answer. |
| `limited · lines 1–N of M · continue: {…}` | The answer stopped at the ceiling (80,000 characters). Send the request shown. |

Tool rules per harness ([types.ts](../src/harnesses/types.ts) `toolView`):

| Harness | `patch` (input and output shown as the patch) | `file` (successful output listed by size) |
| --- | --- | --- |
| Claude Code | `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | `Read` |
| Pi | `edit`, `write` | `read` |
| Codex | `apply_patch` | none |

A `patch` call with no recorded change, or one that failed, is shown in full. Every other
tool is shown in full. Unknown tools are always shown in full.

## Search

| Text | Meaning |
| --- | --- |
| `search · "…" · 3 turns with all the words, 12 with some, best first` | What was searched, and how many turns hold every word of a phrasing, or only some. |
| `not searched: session <id>, which could not be read: …` | That session's turns are missing from the answer, and why. The others are searched. |
| `searched in part: t3 in session <id>, …` | Part of that turn (a reply, its input or a command) could not be read, so it may be missing from the answer. The next search reads it again. |
| `t10 in 7e1f2a3b  claude-code  <time> · …` | A turn, its session, and its call and change facts (subagents included). |
| `not finished at this version` | The session's last turn, with no finish reported and a call still without its result. It goes last in a word search, because the turn that asks holds the words it asks with. |
| `match  reply: …` | Where its words are: `input`, `reply`, `command` or `changed file`. `(some of the words)` when it does not hold them all. A word over 100 characters shows its start and `…`, and the line stops at 2,000 characters: the match says where the words are, the opened turn has them whole. |

The inputs, all replies, shell commands and changed file names of a turn are searched; tool
output, patches, thinking and commands that read Wisdom (even if they also do other work) are
not. Each phrasing ranks turns that hold all its words first (BM25, English word endings
ignored), then those with some; the phrasings' rankings are merged (reciprocal rank fusion). After three turns a session's others
go last. No model is used, and the index is in the daemon's memory, never on disk. Shared
copies are searched at their own versions.

## Status words

| Word | Meaning |
| --- | --- |
| `ok` / `failed` | The harness reported success or an error. A finished tool is not correct code. |
| `outcome not recorded` | A result was recorded without a success flag. |
| `script step` | A call that is the harness's own scripting of tools (Codex `exec`, `wait`), shown whole. The actions it ran are their own calls, such as `Bash`. Their link is only timing, and a glance counts only the actions. |
| `reported-by-harness` | A change the harness reported for a tool when Wisdom observed none (the daemon was down, for example). The diff is the harness's claim, not an observation. |
| `pending` | No result yet, while the session records. |
| `no result recorded` | No result, and the session is no longer recording. |
| `result from transcript` | No result hook arrived; the result was taken from the harness's own transcript. |
| `seen only in transcript` | The call appears in the transcript with no hook for it. |

## Commits

`glance` with `commit` reads a git commit through the recordings. Nothing is stored; the
same commit at the same version gives the same text, apart from its guide, which is shown as it is
now (a guide written later appears in an earlier version's reading). It is implemented in
[src/team/commits.ts](../src/team/commits.ts).

| Text | Meaning |
| --- | --- |
| `commit 1a2b3c4d5e6f · <subject> · committed <time> · version N` | The commit, and the version every position below is read at. |
| `parent … · 4 files · 5 pieces: 4 from recorded steps, 1 not recorded` | A piece is one hunk of the commit's diff against its first parent (no context lines). A merge is read against its first parent. |
| `the commit's own diff: git show <hash>` | The diff itself is not repeated; each piece's `@@` header matches git's. |
| `@@ -2,1 +2,1 @@  t1/c1 in session 7e1f2a3b` | The recorded step that wrote these lines or removed them. Several steps and sessions are listed together, separated by `;` between sessions. |
| `t4 (changed outside any recorded step)` | The step is a change a session saw while no tool call ran (`external-or-unknown`): a person, a formatter, a pull. `outside` when it fell between turns. |
| `not recorded` | No recorded change explains it: made before recording, while nothing was recording, or in a session whose data is gone. `2 lines not recorded` beside steps: part of the piece. |
| `whole file from …` | Lines could not be matched (binary, a missing patch), so the steps that produced the committed file are listed. `earlier changes not recorded`: the steps reach the committed file, but not back to the parent's. |
| `outside this project, not recorded here` | The file is in the repository but not in the folder Wisdom records. |
| `not recorded: excluded from recording` | The path is excluded (`node_modules`, `.wisdomignore`, …). |
| `lined up by file, not by line` | The steps explain the file, but git's diff lines this hunk up differently (repeated lines), so all of the file's steps are listed. |
| `only put content back or changed line endings, not credited: …` | These steps restored content the file had before (`git stash pop`) or only changed its line endings. The lines stay credited to the steps that wrote them. |
| `sessions` | Each session with a step in the commit, and its positions. Open them with `capture` and `open`. |
| `record kept when the commit was made, <time>` | Read from the record Wisdom kept in `refs/wisdom/records/<commit>`. `worked out now from the recordings`: no record was kept, so it was worked out on request. |
| `(changed since the commit)` | A kept step whose session no longer has that exact change (its hashes differ). |
| `(not fetched)` | A kept step in a teammate's session that is not here yet: `git pull` (with `wisdom team sync on`) brought the record, not the session. This is the remote's state, not a fault; `wisdom team fetch` brings it. The record's line says how many: `N steps in teammates' sessions not fetched here (wisdom team fetch brings them)`. |
| `(session not available)` | A kept step whose session is not here: deleted (by the team, or here), or this machine's own and gone. |
| `guide · written by claude-haiku-5-5 via Claude Code, <time> · derived, not evidence · …` | A model's account of the commit for reviewers, written after it (team mode). The line ends with what Wisdom's check found: that it covers every piece and its citations exist (not that it is right), or what did not pass. |
| `… for alice (git name, unverified)` | The git name on the machine that wrote the guide (team mode). Git does not check it. |
| `guide · written by Wisdom, no model` | Team mode, unless the person turned model guides on (`wisdom guide model on`): Wisdom wrote the guide from the record, naming each turn that made part of the commit and quoting its request. It says nothing about why beyond those requests. Before 0.6.2 the label ended `(wisdom guide off)`. |
| `record kept later, <time>, because the job after the commit did not finish; …` | A commit's record kept by recovery (the next push, `wisdom guide <commit>`, or the daemon starting the job again) more than two minutes after the commit. It reads the recordings up to the commit's time, like one kept at commit time. |
| `guide · plain, built from the record now, no model · derived, not evidence · not stored; …` | Local mode, a kept record with agent work and no stored guide: the same plain guide, built from the record each time it is read and never stored. The line ends with `wisdom guide <commit>`, which has a model write one. |
| `Asked in t2: "<request>" [… N more characters: open t2 to read it all]` | In a plain guide: a request longer than 300 characters, cut, with how to read the rest. |
| `guide · none: <reason>` | A commit with agent work and no guide, and why: no writer installed, the writer failed. |
| `<session>  <harness>  t1/c2 · window t1–t4` | Under `sessions` in a commit's record: the turns of that session its guide covers, from the person's previous commit on the branch up to this one. |
| `window: since your previous commit on this branch, <commit> (<time>)` | Where the guide's window starts. Without an earlier commit of theirs on the branch: `from the start of these sessions`. |
| `its message carries N recorded commits through their Wisdom-Record lines` | A commit made from others (a squash merge, a cherry-pick) with no [link](team.md#commit-links): their records follow, each under `── carried: <commit>`. The backup way; a link is read first. |
| `squash merge of PR #12, from GitHub's pull request: it came from 2 commits; their records follow` | A commit with no record of its own and a [link](team.md#commit-links): how it was made (`amended`, `rebased`, `squash merge of PR #n`, `rebase merge of PR #n`, `history rewritten by git filter-repo`, `rewritten`) and on what basis (`git reported the rewrite`, `from GitHub's pull request`, `from git filter-repo's commit map`, `paired by patch-id: the same change`, `paired by position only, since its change differs: a weaker link`). Each record follows under `── from: <commit>`; `through <commit>: …` when it took a link of a link. |
| `no record of this commit is here: not pushed, or made without Wisdom (wisdom team fetch)` | Under `── from:`, a commit the link names whose record is not in this clone. |
| `its change differs from the commit it came from (edited in the rewrite)` | A link from one commit to one whose patch-id is not the old one's: the rewrite changed what the commit does (an amend that changed files, a cleanup that removed one). |
| `amended, git reported the rewrite, from <commit>` and `the record from before: wisdom glance --commit <commit>` | A commit with its own record and a link: where it came from, and the request that reads that record. |
| `its own record does not explain all of it; the records from before follow, as the work was then` | After the line above, when some piece has no recorded step (a teammate rewrote the commit): the records its link leads to follow, each under `── from: <commit>`. They describe the older commits, whose lines may have changed since. |
| `read Wisdom · N calls · C characters returned, about T tokens` | In a session's glance: how much this session read from Wisdom. Tokens are estimated at four characters each. |

How a piece is matched: each recorded change stores a hash of the whole file before and
after it. Starting from the committed file, Wisdom follows the recorded changes back, each
one whose result is the file the next one started from, until it reaches the parent's
file. The lines are then traced through those changes' patches. A session is linked only
because it produced these exact bytes, never because it touched the same file name.
Changes recorded after the commit's time are not used. Every session open in a project
sees each edit, so one edit can be seen several times. A sighting during a tool call beats
one outside any; among those, the call whose own input names the file or holds the added
text, then the earliest. When that still leaves more than one session (a session waiting on
a long command also sees the edit when its command ends), the piece lists every one of them
rather than guessing. The committed file is compared both
as git checks it out and as stored, so line-ending conversion does not break a match.

## Records behind the text

| Name | Meaning | Caveat |
| --- | --- | --- |
| Workspace | Canonical project directory | Windows casing is normalized. |
| Harness | The coding agent recorded (`pi`, `claude-code`, `codex`) | |
| Session | The harness's logical conversation (`sessionId`) | One session has one capture; a resume or a pause continues it. |
| Capture | The record of one harness session, named by that session's ID | A resume continues it; `/clear` or `/new` starts another. |
| Record | One immutable observation | `seq` orders records within a capture. |
| Version | Global SQLite append revision | Fixes the evidence a read sees. It is not a filesystem snapshot. |
| Request (`input`) | A user input as the harness reported it | Records arrival, not when a queued input was consumed. |
| `toolCallId` | The harness's call/result ID | Unique only within a capture. |
| Patch | UTF-8 unified diff of an observed creation, modification or deletion | Creation and deletion diff from or to empty, so contents are visible. Binary or non-UTF-8 files have no patch (`patch not recorded: binary-or-non-utf8`). Renames are a delete and a create. |
| Payload | An exact stored hook body or patch | SHA-256 addressed, inside the capture directory. |
| Usage | Tokens and cost one model response reported | Counted once per response; history from before a capture is excluded; cost only where the harness reports it. |
| Gap | A known missing or limited observation | Listed as `not recorded`; three or more of one kind share a line: `<kind> ×N · first (seq a): … · last (seq b): …`. |

`observed during c1` (record value `observed-during-tool`) means the change was seen while
that call ran. Other active calls and external writers may have contributed; overlapping
calls are kept in `activeToolCallIds`. `external-or-unknown` means no tool call was running.

Assistant text and native transcript lines are linked to the input that was most recent
when they arrived, or to a recorded native turn ID. That link is temporal; after steering,
compaction or queued input it can be wrong about intent.

## Usage views

Usage reads `POST /view` (`projects`, `project`, `capture`, `turn`, `record`,
`native-result`). These return records as stored, for drawing; agents use the ledger.
