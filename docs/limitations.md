# Limitations

What doesn't work yet, what can't work, and roughly how much effort each one needs. Plans for these are in the [roadmap](roadmap.md).

**Effort:** S is a small change, M touches several files, L is a new part of the tool. These are rough sizes, not time estimates.

## At a glance

| Limitation | What it means for you | Effort |
| --- | --- | --- |
| Each project stands alone | By design, each project has its own daemon, Usage and Commits pages and address, and there is no view across projects. | By design |
| The daemon starts and stops in the terminal | Usage deletes sessions and repairs hooks, but it is served by the daemon, so it can't start it and stopping it would close the page. | By design |
| At most about 20 projects running at once | Each running project takes three ports (the daemon, Usage, Commits), and each stays in memory. | L |
| Search matches words | `wisdom glance --search` finds words, not meaning, and not misspelled ones; an agent adds the synonyms. The words of a message whose file cannot be read are missing without a note. Tool output, patches and thinking are not searched, and Usage has no search box. The first search after the daemon starts reads every session to build its index (seconds on a long history; later searches read only new turns), and the index stays in the daemon's memory until it stops. | M |
| Delete only in Usage | Sessions are deleted from Usage; there is no command for it in the terminal. | S |
| An asked session only reads | With `wisdom ask`, the session reads and replies, held to reading by its harness; the work goes on when you continue it with the command it prints (the agent's own resume). Verified with Claude Code and Codex (whose hooks must be trusted first). Pi can't be asked, since it reads only through its shell. Only Claude Code tells its shell which session it is in (from Codex or Pi, pass `--source`). | M |
| Connected recording has limits | With `wisdom connect`, Claude Code and Pi record only when started in the project's top folder; Codex needs the project trusted and Wisdom's hooks reviewed once, and ignores them in a git worktree. A session started in a subfolder is read later from its session file, without live detail. An agent whose project settings file git tracks is not recorded. | M |
| Failed subagents go unmarked | A subagent cut off before it stops loses its report, transcript and tokens, with no gap to say so. | M |
| Sessions aren't linked | Forks and `/clear` are a flat list, and `/rewind` isn't marked. | M |
| Commit records cover your own new commits | Wisdom keeps a record for commits it sees you make while it runs. Others are worked out when asked; a deleted session then turns its pieces into `not recorded`. Merges get no record, and a rename shows as a delete and a create. | M |
| Team mode is new | Tested on GitHub, not yet GitLab. The default guide writer needs Claude Code installed. Fork contributors can't push hidden refs; the CI job copies them at the merge. Commit links that GitHub's merges need come from that CI job, verified with a stand-in for GitHub's API so far, not yet a live repository. A conflicted cherry-pick is not linked. See [Team mode](team.md#limits). | M |
| Huge commits | A commit of thousands of files takes minutes to record, its model guide can run out of time, and Usage slows on a turn that changed that many files. | M |
| Deleting from a remote | A deleted session stays fetchable by hash until the host cleans up, and there is no command to delete a commit record. | M |
| Model guides need their sessions | `wisdom guide <commit>` reads the sessions a commit's record names, so it cannot write a guide once one was deleted; it says so. The plain guide in `glance --commit` needs only the record. | S |
| `git push --mirror` sends records | A normal push never sends `refs/wisdom/*`. A mirror push sends every ref, so commit records and model guides go too, in local mode as well. | Ongoing |
| Long replies through a shell | A harness can cut long shell output. Claude Code saves it to a file and Codex removes the middle, both with a notice, and the skill teaches agents to read the rest. It relies on the agent following that. | S |
| The secret check finds known shapes only | `wisdom share` catches common keys, tokens and `PASSWORD=` style values, and misses others. Look through what you send. | Ongoing |
| Codex cost is an estimate | Codex reports tokens, not cost. Usage prices them at OpenAI's standard API rates for short prompts, read on a set date. Long prompts cost more, prices change, a model not in the table shows no cost, and on a ChatGPT plan you aren't billed per token. | S to keep current |
| Large projects | Past 10,000 files or 64 MiB of retained contents, changes become gaps instead of diffs. | M |
| Sessions sharing a folder | Two sessions in one folder see each other's changes, labelled honestly. A commit gives each piece to the session whose own call named the file or held its text; when none did, it lists every session that saw it. | L |
| Native formats can change | A new harness version can change what Wisdom reads. `wisdom doctor` shows when you're past the last tested version. | Ongoing |
| Database upgrades | There is no upgrade step yet. One will come with the first change to the database layout. | M |
| Recordings aren't redacted | Recordings keep secrets exactly as they appeared, on your machine. Only what leaves it is redacted: share files, exports, and in team mode the pushed sessions and records. | L |

## What can't be recorded

What a harness does not report cannot be read: thinking a provider encrypts, tool paths that bypass hooks, and changes made by other processes (shown as `external-or-unknown`). These are marked where they occur, never filled in.

## Details

### Recording

- Native session mirroring and idle watcher processing run every 500 ms. Before a tool runs, the harness waits for its start observation to be delivered, or kept in the spool. File changes are observed at tool boundaries, not after every internal filesystem write.
- Direct file tools (Pi `read`/`edit`/`write`; Claude Code `Read`/`Edit`/`Write`/`NotebookEdit` and read-only tools) inspect their named target and watcher hints. Shell and custom calls reconcile the tracked workspace afterward. An idle reconciliation also runs every 30 seconds as a watcher fallback.
- User shell commands outside model tool hooks are observed through filesystem activity and native records. They are not automatically attributed as agent tool calls.
- Changes during tools are labelled `observed-during-tool`, with all active tool IDs. This is temporal evidence, not proof of exclusive authorship. Idle changes are `external-or-unknown`.
- A failed tool can leave changes, which are still recorded. Pending calls remain visible if recording stops.
- If recording fails, nothing is blocked: the event is kept in the spool and the daemon is started. A warning is shown only when the daemon refused the event, was too slow, or could not be started (Claude Code and Codex hooks exit 1, Pi shows a notice). What the spool can't hold is the file baseline, so changes made while the daemon was down have no patch. A session whose hooks never ran has only what its own file says.
- Native-message links to a turn are temporal, especially after queued input, steering or branching. Read versions freeze evidence, not the codebase itself.

### Files

- Baseline contents live in memory. An individual observed file is capped at 1 MiB, a workspace scan at 10,000 files, and retained baseline bytes at 64 MiB. Limits and read errors produce visible gaps. Scans are synchronous and can briefly delay queries, so use a bounded workspace.
- `.git`, `.wisdom`, `.npm-cache`, `node_modules`, `dist`, `build`, `.next`, `.venv` and `__pycache__` are excluded by directory name. Symlinks are excluded. Permissions and ACLs are not tracked.
- Renames appear as delete + create. Creations, modifications and deletions store UTF-8 unified diffs when possible. A created or deleted file diffs from or to empty, so its contents are readable. Binary changes get hashes and a missing-patch explanation. Full historical restoration is not promised.

### Storage

- SQLite commits use WAL and FULL synchronous mode. Payload and native-file writes are separate and are not one atomic, power-loss-safe transaction with the database. Recorded recovery gaps and mirror mismatches appear in recovery coverage. Native records above 32 MiB and requests above 16 MiB are explicit limits.

### Subagents

- A subagent's tool calls, their results (failed ones included) and its file changes are recorded as they happen. Its transcript copy, its token usage and its final report are recorded only when the harness sends the subagent's stop event. If a subagent fails, is interrupted, or the session ends before that event, those three are missing and Wisdom does not yet mark that the stop never came.
- Wisdom records no success or failure for a subagent as a whole. Read the result of the call that started it (`→ a1`) and its own calls. Whether each harness sends the stop event for a failed subagent has not been verified.

### Not implemented

LLM-inferred intent, candidate-bound test certification, fixed code review snapshots, and automatic multi-agent attribution. Reverse search from a line of code to the turn that produced it is planned for multi-agent work.

Limits specific to one harness are in [harnesses](harnesses.md).
