# Usage

## Commands

| Command | What it does |
| --- | --- |
| `wisdom` | A short welcome: where this project stands (connected agents, recording, team mode) and what to run next. It changes nothing. `wisdom --help` lists every command. |
| `wisdom connect` | Set Wisdom up in this project (see [setting up](#setting-up)): every installed agent, plain `claude`, `codex` and `pi` started here, records, with your own login: Wisdom's hook and reading skill in the project's own settings, kept out of git. Running it again asks again, with your current choices as the defaults, picks up an agent installed since, and repairs everything. See [how recording works](#how-recording-works). |
| `wisdom disconnect` | Take out exactly what `connect` added, and in a team repo Wisdom's git hooks too, which no command then puts back until you connect again. Recordings are kept; `--delete` then deletes this project's, after a yes. A delete that cannot be confirmed changes nothing, so the project stays connected. `--yes` confirms only with [`agents: trusted`](#who-may-delete). |
| `wisdom delete <session>...` | Delete sessions from this machine, the project staying connected: by name, or chosen with `--all`, `--empty`, `--before <YYYY-MM-DD>` or `--pushed`. What goes is listed first, then confirmed. See [deleting sessions from the terminal](#deleting-sessions-from-the-terminal). |
| `wisdom uninstall` | Undo Wisdom in every project on this machine: stop its service, disconnect, and after a yes delete recordings. Run it before `npm uninstall -g @wisdomlayer/wisdom`. See [uninstall](installation.md#uninstall). |
| `wisdom handoff <harness\|session-id> [--source <session-id>]` | Continue the work in a new session of any harness, or an existing session, opened in this terminal; it reads another session first. See [handing work on](#handing-work-on). |
| `wisdom ask <claude\|codex\|session-id> "…"` | The same in the background, reading only: its reply is printed, with the command that continues that session. See [asking a session](#asking-a-session). |
| `wisdom share <session>...` | A file for a teammate who has Wisdom (they read it with `wisdom import`), after a check for secrets. See [sharing a session](#sharing-a-session). |
| `wisdom import <file>` | Read a teammate's shared file in this project, read-only. `--remove <share-id>` takes out a share. See [reading a shared session](#reading-a-shared-session). |
| `wisdom clone <session>` | Carry a session on as a new session of the same harness, its history copied. See [cloning a session](#cloning-a-session). |
| `wisdom export <session>` | Markdown for anyone, no Wisdom needed, after a check for secrets. See [exporting a session](#exporting-a-session). |
| `wisdom glance [session\|latest]` | List recorded sessions, or show one session's shape and every turn. |
| `wisdom glance --search <words>` | Find turns across sessions. Repeat `--search` with other words for the same thing; `--file <path>` keeps turns that changed that file or a file in that folder (whole parts of the path), `--since <YYYY-MM-DD>` turns from that day's local midnight on. |
| `wisdom glance --commit <commit>` | Show which recorded steps made each piece of a git commit, and which pieces no recording explains. |
| `wisdom guide <commit>`, `wisdom guide model on\|off` | Commit guides in any mode: write one commit's guide now (`--model`: by a model; `--ignore "<session>: <reason>"`: leave a session out), and whether a model writes one after each commit. Local mode keeps them on this machine. See [Guides in local mode](team.md#guides-in-local-mode). |
| `wisdom team …`, `wisdom team check --range` | Team mode: git hooks, commit guides written by a cheap model, sharing sessions through your git remote, the CI check. See [Team mode](team.md). |
| `wisdom open <position> --capture <session\|latest>` | Read one turn, tool call or subagent, whole. |
| `wisdom view` | Print the address of every page there is: Usage, Commits here, and the team's Commits once deployed. |
| `wisdom view usage` | Print the address of Usage, the live view of your sessions. Before 0.7.0: `wisdom usage` or `wisdom dashboard`. |
| `wisdom view commits [--local]` | Print the address of Commits on this machine: main and your branches, each commit's record and the sessions behind it, live. See [Commits on this machine](#commits-on-this-machine). Before 0.7.0: `wisdom commits`. |
| `wisdom view commits --team` | Print the address of the team's Commits, as `wisdom commits deploy` wrote it in `wisdom-team.yaml`. |
| `wisdom commits deploy\|build\|prune` | Team mode: set up the same dashboard for the whole team, from your git remote, behind a GitHub sign-in (`deploy`, once); build and tidy it in CI. See [Commits for your team](team.md#commits-for-your-team). |
| `wisdom doctor` | Check that everything is working. See [installation](installation.md#check-a-project). |
| `wisdom daemon start\|run\|status\|stop` | Control the background service. `run` stays in the foreground. |
| `wisdom mcp` | Serve the optional `ledger` tool over MCP. See [agents](agents.md). |
| `wisdom <group> …` | Commands an add-on package adds, when one is installed; `wisdom --help` names the group. See [Commands from an add-on package](#commands-from-an-add-on-package). |

Every command finds `.wisdom/` from the current folder upward, the way git finds `.git`. `--cwd DIR` starts looking from another folder, and `--data DIR` or `WISDOM_DATA_DIR` names the data folder directly. `--claude-bin`, `--codex-bin` and `--pi-entry` select other installations of a harness.

## Setting up

`wisdom connect` records every agent installed on your machine: there is no question about which. An agent you install later is recorded once you run `wisdom connect` again. It asks only about team mode, and each question has one answer marked recommended, which Enter takes:

1. **Share sessions with a team through this repo?** Asked only in a git repository with a remote and no `wisdom-team.yaml`. `No, just me` is recommended: nothing leaves your machine. `Yes, I maintain this repo` writes `wisdom-team.yaml` for you to commit, which turns [team mode](team.md) on for everyone, then offers the team's Commits dashboard (recommended: no) or, without it, the CI check that keeps records linked after merges (recommended: yes).
2. In a repository already in team mode there is no question about sharing, only a notice: the sessions behind your commits are pushed with them, and anyone who can read the repository can read them. Then: **Bring teammates' records when you git pull?** (recommended: yes; see [`wisdom team sync`](team.md#commands)).

With no one to ask (a script, CI, an agent's shell), nothing is asked: the project stays as it is about team mode, and `.git/config` is not changed; the command for each is printed.

## How recording works

### Connected: your own login

`wisdom connect` puts Wisdom's hook in the project's own harness settings: `.claude/settings.local.json`, `.codex/hooks.json` and `.pi/settings.json`, with the reading skill in `.claude/skills/` and `.agents/skills/`. Then `claude`, `codex` and `pi`, started in the project as you always do, record with your normal login. Nothing reaches git: those paths go in `.git/info/exclude`, your clone's own ignore file. A settings file git already tracks (a committed `.codex/hooks.json`, say) is left alone, and that agent is not recorded: `wisdom connect` names the file, since Wisdom will not put this machine's paths in a file your teammates get. Untrack it (`git rm --cached`) and connect again to record it. A harness connected earlier but not found on a later `wisdom connect` (off PATH in that terminal, say) is left as it was, its files still excluded. Wisdom only adds its own entries and keeps everything else in those files; `wisdom disconnect` takes them out again. Your global harness settings are not touched.

What each harness loads, verified on Claude Code 2.1.319, Codex 0.166.0 and Pi 1.2.0:

- **Claude Code** records when started in the project's top folder. Started in a subfolder, it does not load the project's settings, so it is not recorded.
- **Codex** asks once to trust the project, and Wisdom's hooks must then be reviewed once in its `/hooks`. It records from the project's folder or any below it, but it ignores the project's hooks inside a git worktree ([openai/codex#27133](https://github.com/openai/codex/issues/27133)).
- **Pi** records when started in the project's top folder, once you trust the project when it asks.

Your harness keeps its sessions in its own home (`~/.claude`, `~/.codex`, `~/.pi/agent`). Wisdom copies this project's sessions into `.wisdom/`, and its safety net reads only this project's session files changed since you connected. A clone or a handoff's new session goes into that home too, so it resumes under your login.

**Resuming is the agent's own.** `claude --resume`, `codex resume` and `pi --resume`, started in the project, load the project's settings like a new session does, so the resumed session goes on recording into the same record. The glance of a session prints the exact command (`resume with: …`).

### Sessions from Wisdom's separate login (before 0.7.0)

Earlier versions could give each agent a home of its own in `.wisdom/harnesses/<harness>/home/`, with its own login there, started by `wisdom track`. That is gone, along with `wisdom resume` and `connect --separate-login`: an agent picks its home only from an environment variable, so a plain `claude` could never use it. Sessions recorded there stay readable, and `wisdom handoff <session-id>` and `wisdom clone` still continue them, since Wisdom starts the agent itself and can set that home. `wisdom doctor` says when an agent is set up only there; `wisdom connect` records it with your own login.

### How Wisdom records

**Wisdom never stops the harness.** Each hook sends its event to the daemon. If the daemon is down or refuses, the hook keeps the event in `.wisdom/spool/` and starts the daemon. It shows a warning only when that is not enough: the daemon refused the event, answered too slowly, or could not be started. The daemon records kept events in order when it is back, marked `delivered-late`. File changes made while it was down are not observed, and the glance says so.

**Nothing goes unnoticed.** Every 10 seconds the daemon looks at this project's session files in your own harness homes changed since you connected (and at any left in Wisdom's separate homes from an earlier version). A session file with no record, unchanged for two minutes (hooks untrusted or disabled, for example), becomes a record read from that file. Its typed prompts appear as `in (from session file)`, its replies, calls and results as the harness wrote them, with a `not-recorded-live` gap (no hook events, no observed file changes). Lines a session gained while nothing recorded are read the same way.

**One session, one record.** Wisdom records each harness session under that harness's own session ID. There is no second ID and no launcher in between. Two sessions running at once (a background `/fork`, two terminals) are two records, both recording. A session ends with the harness's own end event, or after 10 minutes with no event and no tool running (`idle`), and its next event continues it. Resuming continues its record: its turns go on from where they stopped, and the glance lists a `not-recording-between-visits` gap, because file changes made while nothing was recording are not observed. Forks and branches are recorded as separate sessions, without a link to their parent yet. When a harness moves a session's file (Claude Code does on entering a worktree), the copy follows it.

**Linked git worktrees.** A session started in a worktree belongs to its main project. Each session watches its project and any worktree it works in, and records those changes with the worktree's name and branch and paths relative to it. A worktree gets its baseline when the session first works there, so checking it out is not logged as changes, and a `worktree-entered` gap marks what came before. Files changing in a worktree the session never worked in get one `other-worktree` gap and no diffs. Work in a folder outside the one being watched is marked `outside-watched-folder`.

## Handing work on

When an agent runs out mid-task, you want another harness to carry on, or a session finds a problem that belongs to another session's work, hand the work on. The other session opens in your terminal and reads that session first; you carry on there.

```sh
wisdom handoff codex                          # a new Codex session reads the newest session from another harness, else Codex's own
wisdom handoff pi --source 0f3c8a1e-…         # name the session to read, by its ID or first 8+ characters
wisdom handoff 0f3c8a1e-… --source 01a1aca0-… # resume an existing session, which reads what happened since
wisdom handoff codex "the tests fail on CI"   # add what it should know to its first prompt
```

The words can also follow `--` (`wisdom handoff codex -- the tests fail on CI`), but PowerShell drops a `--` it is given, so quoting them works in every shell.

The new or resumed session starts with a first prompt Wisdom writes from facts, never a summary. It starts with your words, then names the other session's full ID and tells the agent to read it with `wisdom glance` and `wisdom open`, before changing anything, and to check its claims against its own evidence. It says how many turns the session has (start with the newest), which files it changed, the branch, commit and number of files not committed, and, for an existing session, which of its own files are different on disk since it last worked, so it does not trust a stale memory. Nothing is summarized: the agent reads the record itself, through the skill in its home. Claude Code may run Wisdom's two reading commands without asking you; everything else asks as usual. The words are labelled as the sending session's own when the handoff runs from inside it, and as yours when you type it in a terminal. An agent that hands off writes, in the quoted words, the goal, what it found (with positions such as `t3/c2`), what it tried and ruled out, and what it wants back.

### Asking a session

`wisdom ask` hands the work on without opening anything: the other session reads it in the background and changes nothing, so you, or the agent that ran the command, keep working. It takes what `handoff` takes (a harness or a session ID, `--source`, your words), except Pi.

```sh
wisdom ask 0f3c8a1e-… "add(2, 3) gives -1; is calc.js yours?"
```

The work goes on in that session later: the command prints its `Continue it:` line (the agent's own resume, such as `claude --resume <id>`). It replies in four parts: what happened, what is still open, conflicts with its own earlier work (or, for a new session, its questions), and what it would do next. The harness runs in its own background mode, held to reading by the harness itself, not only by the prompt. Claude Code runs `claude -p` with no editing tools and `dontAsk`, so its shell runs only `wisdom glance` and `wisdom open`, and it may read the project's files. Codex runs `codex exec` in its `read-only` sandbox. Pi can't be asked: it reads a recording only through its shell, which could also change files; it can still be the session that asks. The command waits, then prints `Answered: …` with the session that answered and its reply, or `No answer: …` with its log. Ctrl+C stops the waiting, not the session. Before 0.7.0 this was `wisdom handoff --emit`. Replies and logs are kept in `.wisdom/handoffs/`.

Run from inside a Claude Code session, the handoff reads that session by default: Wisdom's SessionStart hook gives the session's shell its ID as `WISDOM_SESSION`. From Codex or Pi, name it with `--source` (`--from` before 0.7.0). An agent asks (it can't open a session in its own terminal), as a background command if its harness can, so it keeps working while it waits.

Each session says how it is linked. The glance shows `continues <id> (<harness>)` for a new session, or `continued after <id> (<harness>) · at t5` for an existing one, and Usage shows the link from both ends. One handoff links one session: a `/clear` or `/new` later in the same process is not a continuation.

A session that is still running can't take outside input, so a handoff into one starts nothing and prints the prompt for you to paste, and the command for a new session instead. A very long existing session gets a note suggesting a new session instead, because its old context plus the reading can fill the window quickly. Codex needs Wisdom's hooks reviewed once in its `/hooks`, as for any connected Codex session. A handoff's new session always runs connected, so the project must be connected for that agent; the handoff says `Run: wisdom connect` otherwise.

## Sharing a session

```sh
wisdom share 0f3c8a1e                       # one session, by its ID or first 8+ characters
wisdom share 0f3c8a1e 01a1aca0 --out a.wisdom-share
```

This writes one file holding the sessions' records, their payloads and patches, and the harness's own transcript copy. It never holds logins, the spool or the daemon's details. By default it goes to `.wisdom/shared-out/`, which git ignores, so a file can't be committed by accident. Send it however you like. Your teammate reads it with `wisdom import`.

Before anything is written, Wisdom checks for values that look like secrets (API keys, tokens, private keys, `PASSWORD=` and similar) and for personal details a harness writes into its own transcript (email addresses, and Claude Code's organization ID), and lists each one, masked, with where it appears:

```text
Found 2 possible secrets:
  1  openai-key         sk-pro…3456       t1 · Bash output  (and 2 other places)
  2  secret-assignment  hu…               t1 · patch of notes.txt

Redact all and share? [r] redact all  [c] choose one by one  [k] keep all  [x] cancel:
```

- **Redact** replaces the value with `[redacted by sender: <kind>]` everywhere it appears in the file. Your own recording is never changed. The file lists each redaction, never its value, and names any patch a redaction edited.
- **Keep** sends the value as it is, for example a fake key a test depends on.
- **Cancel**, or any answer not understood, writes nothing.

Without a terminal to ask in, `--redact` or `--keep-secrets` says what to do. Without either, nothing is written. The check also says how often your home folder path appears, since it includes your username. It finds the shapes it knows and will miss others, so look through what you send.

## Reading a shared session

```sh
wisdom import 0f3c8a1e-20261106-1402.wisdom-share
```

Or drop the file into `.wisdom/shared/`: the daemon imports it within a few seconds, once the file stops changing. A file it can't import is renamed `.rejected`, with the reason in `.wisdom/daemon.log`.

Each import is a **share**: a read-only copy with an ID of its own (8 characters, such as `7f3a91c2`), kept in `.wisdom/shared/`, never merged into your own recordings. There is no duplicate check, so a session shared with you twice is two shares, even when the content is the same. The same file read twice is still one share. `wisdom import` prints each share's ID:

```text
wisdom import 0f3c8a1e-20261106-1402.wisdom-share
Shared with you from shop-api, shared 2026-11-06 14:02Z, 1 share, each named by its share ID:
  7f3a91c2  claude-code  3 turns, session 0f3c8a1e-…
Read-only, as recorded on the sender's machine. Read it with: wisdom glance 7f3a91c2 · remove it with: wisdom import --remove 7f3a91c2
```

A share keeps the session ID its harness gave it, in its records and its transcript, so the evidence is never rewritten. Your own session, recorded in this project, is never copied: reads show your recording. Then read a share like any session:

```text
wisdom glance
…
shared with you · 1 share, read-only, each named by its share ID

7f3a91c2  claude-code  2026-11-06 10:00Z  3 turns  session 0f3c8a1e-…  from shop-api, shared 2026-11-06 14:02Z

wisdom glance 7f3a91c2
session 0f3c8a1e-… · claude-code 2.1.318 · closed · version 24
shared copy from shop-api, shared 2026-11-06 14:02Z · read-only, as recorded on the sender's machine
share 7f3a91c2 · session 0f3c8a1e-… · yours: clone or hand off from it; remove it with wisdom import --remove 7f3a91c2
redacted by sender ×2 · patches edited by redaction: notes.txt
```

What a name opens:

- your own session's ID (or its first 8 characters or more): your recording;
- a share ID: that share;
- a teammate's session ID: the copy `wisdom team fetch` brought for a commit, if there is one; otherwise the share made from it, or, when there are several, a list of them to pick from.

To take a share out, `wisdom import --remove <share-id>` (or the session ID, when only one share holds it). When a file held several sessions, only that one goes. Your own recording is refused, and so is a session `wisdom team fetch` brought: [`wisdom team clean <branch|commit>`](team.md#commands) takes those behind finished work off this machine.

Sessions that `wisdom team fetch` brought for commits are the team's: read-only evidence for those commits. They are not listed one by one: `glance` says how many there are, and you read them through their commits (`wisdom glance --commit <commit>`, `wisdom view commits`) or by ID. They are never cloned or handed off from. `wisdom team clean <branch|commit>` takes them off this machine once the work is finished. A fetch replaces one with its newer version and deletes it when the team does. It never touches your shares: when the team deletes a session you hold a share of, `wisdom team fetch` says the share stays and how to remove it. A share may hold what a team push would have redacted, so it is left for you to decide.

A teammate's session is known by who recorded it as well as by its ID (each machine's data folder has a random recorder ID). So if two machines recorded sessions under one ID (a transcript copied to another machine and resumed, say), they stay two sessions, each a commit's evidence only for its own recorder's commits. Read one by `<recorder>/<session-id>`; a plain ID that fits both lists them.

- A shared copy has its own version numbers, so `--at` pins on it stay valid.
- It can't be resumed, because it's someone else's recording. To carry its work on, clone it (below), or start a new session that reads it: `wisdom handoff claude --source <share-id>`.
- Usage lists shares under **Shared with you**, by share ID, labelled with the session and where they came from.
- Checksums catch a damaged file, not a deliberately edited one. Treat what you read as the sender's account of their recording.

## Cloning a session

```sh
wisdom clone 0f3c8a1e
```

A clone is a new session in the same harness that already holds the other session's conversation, so the agent carries on as if it had done that work itself. The source can be one of your own sessions or one shared with you.

- **Always a new session.** It gets a fresh ID and never takes over one already in use, so it can't overwrite or disturb another session. The original is never changed.
- **Recorded from the clone onward.** The glance shows `cloned from <id> (<harness>) at version N · 12 turns`, and only prompts after the clone become turns. The copied turns stay readable in the original. Usage shows them as a collapsed **Cloned history** block that opens the original.
- **Folders are moved.** A shared session's folder paths are rewritten to your project in the copy. Paths inside old tool output stay as they were.
- **Files may differ.** The clone compares each file the session changed with your disk and names the ones that differ, because the agent will remember edits your files may not have.
- **Same harness only.** A Claude Code conversation can't become a Codex one. To continue in another harness, start a new session that reads it: `wisdom handoff`.
- **The whole history goes to the model.** The first prompt after cloning sends it to your model provider, and that usage counts.

Not yet confirmed: whether a clone resumes under a different login than the one that recorded it, since Claude Code signs its thinking and Codex encrypts its reasoning. Claude Code, Codex and Pi all find and open a clone; Pi was resumed in full with a scripted model.

## Exporting a session

```sh
wisdom export 0f3c8a1e                 # saved to .wisdom/shared-out/0f3c8a1e.md
wisdom export 0f3c8a1e --out pr.md
wisdom export 0f3c8a1e --redact --out - | clip   # print it, for pasting
```

A Markdown document for people who don't have Wisdom: a PR description, an issue, docs. Every prompt and reply is in full. Each tool call is a folded block, like `t1/c2 · Bash · failed`, holding its whole input and output, numbered as `wisdom open` numbers it. Each turn's changes follow as raw `diff` blocks, and gaps appear where they happened. Recorded thinking is folded too; thinking the harness didn't record is named, not hidden. Nothing is summarized or cut, and there's no length limit. GitHub, GitLab and most editors open and close the folded blocks.

The same check for secrets as `wisdom share` runs first, with the same choices: redact, keep, or cancel, and `--redact` or `--keep-secrets` when there's no terminal to ask. Messages go to stderr, so `--out -` prints only the document. Your own sessions and shared ones both export; a shared one says so.

## Health, storage and repair in Usage

- **Health:** a line at the top of every page runs the same checks as `wisdom doctor`, in the background, and refreshes every minute. It stays quiet when recording works; open it for each check and the command that fixes it.
- **Repair:** when a harness's hooks point to a copy of Wisdom that moved or is another one, or its reading skill is missing or older, **Repair…** rewrites them the way `wisdom connect` would (and, for a separate home left from an earlier version, as that version did). It first copies every file it changes into `.wisdom/backups/<time>/`, and each backup can be restored from the same place. Sessions already running keep the hooks they started with until they restart, and Codex runs changed hooks only after you review them again in `/hooks`. A project settings file that git tracks is never rewritten.
- **What stays in the terminal:** starting and stopping the daemon. Usage is served by the daemon, so it can't start it, and stopping it would close the page.
- **Storage:** the overview shows the project's disk space: each session's evidence, the database, each harness home in `.wisdom`, and the rest, with the largest sessions. **Clean up…** lists sessions not active for 30 days (change the number), to pick one by one or delete all; the delete dialog below then shows exactly what goes. Nothing is ever deleted on a schedule.

## Deleting a session

Open a session in Usage and press **Delete**. To delete several, press **Select** beside the filters in the session list, tick them (or **All**), and press **Delete…**; a session still recording cannot be ticked. Either way, nothing is deleted until you have read what goes and confirmed:

- **What goes:** the session's record and evidence (`.wisdom/harnesses/<harness>/<id>/`), and its transcript and other per-session files in the project's harness home. The dialog lists them with their size. Deleted rows are overwritten inside `ledger.sqlite`, not just unlinked.
- **Linked sessions:** a session that continues it, or was cloned from it, keeps its own evidence and now says `continues a deleted session`. If one of them is still recording, the dialog names it: its agent may still read the session you are deleting, and those reads will fail.
- **A connected session's own copy:** for a session recorded with `wisdom connect`, the harness keeps its transcript in your own harness folder (such as `~/.claude`). A checkbox, off by default, deletes it too; then the harness can no longer resume the session. Left off, the harness can still resume it, but Wisdom does not record it again.
- **Refused:** a session still recording, until it ends.

Deleting cannot be undone. Wisdom keeps only a hash of the session's ID (`.wisdom/deleted.json`), so it never records that session again. Other sessions' prompts and tool output are not edited, so they may still mention its ID.

**Shared prompt history.** A harness also keeps files every session shares: Claude Code's `history.jsonl` (what its up arrow recalls), and Codex's `history.jsonl` and `session_index.jsonl`. Deleting a session takes only its own lines out of them and leaves every other byte as it was; in a connected session's own harness folder, only when the harness's copy is ticked. If the harness keeps writing to the file while Wisdom reads it, Wisdom tries three times, then leaves the file as it was and says so. Codex's own databases (`state_*.sqlite`, `thread_history_*.sqlite`) are never edited, since their layout can change with any Codex version, so a Codex session's text can remain there.

## Deleting sessions from the terminal

`wisdom delete` uses the same delete as Usage, for one session, many, or all, and leaves the project connected: recording goes on afterwards. `wisdom disconnect --delete` is still the way to delete everything and stop recording.

```sh
wisdom delete 1a2b3c4d 5e6f7a8b         # these, by ID or its first 8 characters or more
wisdom delete --empty                   # sessions with no turn
wisdom delete --before 2026-11-01       # last active before that day's local midnight
wisdom delete --pushed                  # team mode: those the team's store holds whole
wisdom delete --all --preview           # list what would go, delete nothing
```

- **Selectors narrow each other:** `--empty --before 2026-11-01` is empty sessions from before then. Sessions still recording are left out, and said. Named sessions and selectors do not mix.
- **`--pushed`** asks the team's store (the git remote, or `--remote NAME`), not what this clone remembers: a session counts only when the store holds its latest version. One recorded on since its push, or never pushed, is left out and counted, so nothing is lost that the team does not have.
- **Always listed first:** each session with its agent, turns, last activity and size, the linked sessions still recording, and what is refused (a session still recording; a share imported here, which `wisdom import --remove` takes out; a teammate's fetched session, which `wisdom team clean` takes off this machine).
- **`--agent-copy`** also deletes a connected session's own copy in your agent's folder, as Usage's checkbox does; its resume goes with it.
- **`--preview`** lists and deletes nothing.

### Who may delete

Wisdom cannot tell whether a person or a coding agent runs a command, so who may confirm a delete is your choice in `wisdom.yaml`, never a guess:

- **`agents: manual`** (the default): only an answer typed at a terminal confirms. An agent, a script or CI is refused before anything changes, and given the command to run at a terminal. `--yes` is refused too.
- **`agents: trusted`**: `--yes` also confirms, after the same list, so an agent can finish a delete you asked it for. Each such delete says `Confirmed with --yes, as agents: trusted in wisdom.yaml allows.`, so it stays in the agent's recorded session.

This applies to `wisdom delete`, `wisdom disconnect --delete`, and [`wisdom team delete` and `wisdom team prune`](team.md#commands), which remove sessions from the team's store for everyone, and `wisdom team clean`, which removes teammates' copies here. `wisdom uninstall`, which covers every project on the machine, always asks a person. The setting guards against a well-meaning agent deleting by mistake; it is not a lock, since an agent with a shell can edit `wisdom.yaml` or remove files itself.

## Reading a session

```sh
wisdom glance                         # recorded sessions, newest first
wisdom glance latest                  # one session: its shape and every turn
wisdom open t3 --capture latest       # turn 3, whole, in recorded order
wisdom open t3/c2 --capture 0f3c8a1e  # one tool call: full input and output
wisdom open a1 --capture 0f3c8a1e     # a subagent, with the same layers
wisdom open outside --capture latest  # changes and calls outside any turn
```

A recorded session is named by the harness's own session ID, a unique prefix of 8 or more characters, or `latest` (the newest session with a turn). A share is named by its share ID, and a teammate's session a fetch brought by its ID or `<recorder>/<session-id>` ([reading a shared session](#reading-a-shared-session)). A prefix is matched across your own sessions, your shares and the fetched sessions. When it fits more than one session, the command refuses and lists each match with its harness, start time and where it came from (`yours`, `shared with you`, `fetched for a commit`), so you can give more of the ID. Codex and Pi IDs begin with a timestamp, so sessions started in the same minute share their first 8 characters. A session ID that two shares hold, or two machines recorded, is never guessed between: the reply lists the names that open each. When nothing here matches, and the team keeps its data in a store that answers reads, that store is asked ([reading a session that is not here](team.md#reading-a-session-that-is-not-here)); with the git remote nothing is. The reply is plain text, the same for the CLI, HTTP (`POST /ledger`) and MCP:

```text
session 0f3c8a1e-… · claude-code · closed (exit-0) · version 55
resume with: claude --resume 0f3c8a1e-77b2-4c10-9a5e-2d81c6f04b3a (in C:\work\shop-api)
workspace C:\work\shop-api
started 2026-10-24 18:26Z · ended 2026-10-24 18:26Z
4 turns · 8 tool calls · 1 failed · 4 changes · 0 subagents · 82,138 tokens · $0.0063 reported

t3  in        Make the tests pass.
    out       All tests pass now.
    2 tool calls · changed test/login.test.ts

complete · 20 lines
```

- **Glance** shows each user input in full, the start of the turn's last reply, and facts in plain words: tool calls, failures, pending results, changed files (and how many changed outside any tool call), and subagents. Recording gaps are listed as `not recorded`; a kind that repeats three or more times is one line with its count and its first and last occurrence. Work outside any turn is listed as `outside`.
- **Open** returns a turn in recorded order: thinking (or `redacted` with its duration, when the harness recorded only that it happened), replies, each call `c1`, `c2`, … with its status and full input and output, and then all of the turn's patches `p1`, `p2`, … together, raw. Evidence is shown once: an edit's input and output repeat its patch, so the call points to the patch; a successful file read lists its size and is read by opening the call. Each harness adapter declares these rules per tool (`toolView`).
- **Every response ends with one status line**: `complete`, or `limited · lines 1–1,950 of 41,230 · continue: {…}` with the exact request for the rest. One response holds at most 80,000 characters. A line longer than 2,000 characters is split, and each continued piece starts with `⤷`.
- **Every response states its version.** Continuations pass it back as `at`, so a session that is still recording cannot change an answer halfway through reading it.
- `observed during c1` is timing, not proof of authorship. `external-or-unknown` means no tool call was running. Recorded text is evidence, not hidden reasoning.

The [vocabulary](vocabulary.md) explains every word.

### Filters

A filter makes one kind of item cheaper for an agent to read. It runs only with `open`, only when asked for, and says what it left out where it did:

```sh
wisdom open t3 --capture latest --filter test-failures   # test runs without their passing lines
wisdom open t3/c2 --capture latest --raw                 # every item whole, whatever is switched on
```

```text
c2  Bash npm test · failed · 4.1 s
    filtered by test-failures: 212 passing test lines · open t3/c2 --raw for all
```

- **Built in:** `test-failures`, a test run's output without the lines that only say a test passed (node:test, TAP, Jest, Vitest, Mocha, pytest). Failures, stack traces and the summary stay. Runs shorter than 20 lines, and runs it would shorten by less than 200 characters, are left alone. How much it saves in a real review, and whether agents answer as well with it, is not measured yet ([known limits](policy.md#6-known-limits-v0)).
- **Asked for** with `--filter NAME` (repeatable; `filter: ["test-failures"]` over MCP and HTTP). A continue request carries it, so every page is read the same way.
- **Switched on for a team** in `wisdom-team.yaml`: `filters: { on: [test-failures] }` runs them on every `open` in that repository. `--raw` still reads every item whole.
- **Your own**: one `.mjs` file per filter, importing nothing but `node:` modules, in `.wisdom/filters/<name>.mjs` (yours) or listed under `filters.files` in `wisdom-team.yaml` (the team's). The file's default export is `{ name, applies(item), filter(item, { items, links }) }` ([types.ts](../src/read-filters/types.ts)); `filter` returns `{ item, left }`, where `left` says in words what was left out. Return a changed copy: a filter that edits the item it was given fails, and the item is shown whole. Only bodies change (a reply's or thinking's `text`, a call's `input` and `output`, a change's `patch`). It runs only after `wisdom team trust`, which trusts it by its exact content: change the file and it stops running until you trust it again. Two filters with one name are both refused.
- **When something goes wrong** the read goes on, whole: `filter NAME did not run: …` (not found, not trusted, two by that name) under the reply's first line, or `filter NAME failed: …; showing it whole` under the item.

### From a commit

`wisdom glance --commit HEAD` (or a hash or branch) starts from git instead of a session. It lists each piece of the commit and the recorded steps that made it:

```text
commit 86cd3c028ab7 · fix invoice rounding · committed 2026-11-11 10:00Z · version 812
parent f6c0cbf43baa · 3 files · 4 pieces: 2 from recorded steps, 2 not recorded
the commit's own diff: git show 86cd3c028ab7

src/invoice.ts · modify · +2 −1
    @@ -2,1 +2,1 @@  t3/c2 in session 0f3c8a1e
    @@ -3,0 +4,1 @@  t3/c2 in session 0f3c8a1e
src/format.ts · modify · +1 −0
    @@ -1,0 +2,1 @@  outside (changed outside any recorded step) in session 0f3c8a1e
src/util.ts · modify · +1 −0 · not recorded
```

A session is linked only when it produced the committed file's exact contents: Wisdom follows the recorded changes, by a hash of the whole file, from the parent's file to the committed one. `not recorded` means nothing recorded explains that piece. A step that only put earlier content back, such as `git stash pop`, or only changed line endings is listed as `not credited`: the lines stay with the steps that wrote them. Linked worktrees are matched the same way, by contents.

When the daemon sees you make a commit, it keeps that answer as a record in your own `.git` (`refs/wisdom/records/<commit>`, never on a branch), so the link outlives the sessions it points to. Any other commit is worked out when asked. In a repository with `wisdom-team.yaml`, records and sessions can travel to your team: see [Team mode](team.md).

A kept record with agent work also shows a **guide** at the end, `guide · plain, built from the record now, no model`: each session behind the commit and its last point, the last turn begun when the commit was made. Everything before it is the commit's history: start there and read back. It is built each time you read it and never stored. For an account of what the change does and why, `wisdom guide <commit> --model` has a model (Claude Haiku 5.5, through your Claude Code) read the commit's sessions back from there and write one, kept in that commit's record on this machine. `wisdom guide model on` has one written after every commit, through a single `post-commit` hook that changes no commit message and pushes nothing; it is off by default. See [Guides in local mode](team.md#guides-in-local-mode). A normal `git push` never sends `refs/wisdom/*`; `git push --mirror` does.

### Commits on this machine

`wisdom view commits` prints the address of Commits (`http://127.0.0.1:7436` for the first project), a page of its own beside Usage. It starts from git rather than from a session: what landed on main, your other branches, each commit with how its record was found, its pieces, its guide and its sessions, and a session's turns down to the chat view. The same app shows a team its remote once deployed; here it shows this machine only.

- **Only this machine.** Your branches (main included), the records on this machine, your recordings, and in team mode the teammates' sessions [`wisdom team fetch`](team.md#commands) brought here. Nothing is fetched or compared with a remote, and it needs neither team mode nor a remote.
- **Not fetched is not missing.** A teammate's session a record names that `wisdom team fetch` has not brought is shown as *not fetched*, in grey: the record is as it is on the remote, and `wisdom team fetch` brings the sessions behind the branches you have. It never changes a status.
- **Live.** It looks every two seconds at your branch tips, Wisdom's refs and each session's newest record, builds again when one moved, and the open page shows the new build in place.
- **Checked here, not trusted.** Each status is worked out again from this machine's recordings: a step's change must still be in its session, and a guide must pass its check. One of your own sessions a record names that is not here (deleted, or recorded on another machine of yours) is *needs attention*.
- **History before Wisdom.** Without a team file, main's commits from before the first one Wisdom recorded fold into one line: none of them can have a record. With `wisdom-team.yaml`, the line starts at team mode instead.

It runs as its own process, started by the daemon like Usage, and reads the recordings the way any other reader does, so a build never holds up recording. Its build lives in `.wisdom/commits/`, and `--no-dashboard` or `daemon.dashboard: false` leaves it out too.

## Commands from an add-on package

An add-on package installed beside Wisdom may add one command group, `wisdom <name> …`. It exports:

```js
export const commands = {
  name: 'box',                    // one lowercase word
  about: 'Ask the box.',          // one line, for wisdom --help
  run: async args => 0,           // every argument after the name, as typed; returns the exit code
};
```

- **Its options are its own.** Wisdom reads nothing after the name, so the package answers `wisdom box --help` too. The name comes first: options such as `--cwd` go after it.
- **It cannot replace a command.** Wisdom's own words come first, the names it used to have included.
- **It is loaded only when needed:** for `wisdom --help`, and for a word that is no command of Wisdom's. One that cannot be loaded, or offers a name of Wisdom's own, is said there, and every other command works.

## The background service

The daemon listens on `127.0.0.1:7434` by default, or from `daemon.port` in [`wisdom.yaml`](#settings), with Usage on the next port and Commits on the one after. When another project's daemon holds that port, it takes the next free three (7437, 7440, …); Commits moves up further if its own port is taken, and `wisdom view commits` says where it is. `--port N` asks for one port exactly. Its port, process ID and local access token are stored in `.wisdom/daemon.json`, and it binds only to loopback. It keeps running after the harness exits. Background startup errors go to `.wisdom/daemon.log`.

A recording capture becomes interrupted when the daemon restarts. It does not silently resume with a missing file baseline. The session's next event continues it, with a gap for the time in between. A turn that had not settled stays open, so its calls and reply stay in it.

## Settings

`wisdom connect` writes `wisdom.yaml` at the project's top, with every default shown and commented out. Remove the `#` (and the space after it) in front of a line to change that setting. In a git repository it goes in the clone's own `.git/info/exclude`, so it stays yours and no shared file changes.

| Setting | Default | What it does |
| --- | --- | --- |
| `harnesses.claude`, `.codex`, `.pi` | `true` | `false`: `connect` does not record that harness, though it is installed, and takes out its earlier connection. By hand only: `connect` records every installed harness unless this says otherwise. |
| `paths.claude`, `.codex`, `.pi` | the installed one | Another installation, as `--claude-bin`, `--codex-bin` and `--pi-entry` do, for setup, `handoff`, `clone`, `doctor` and the guide writer. A name is looked up on PATH; a path is taken from the project's folder. Pi's is its CLI's `.js` file. |
| `skill` | `true` | `false`: Wisdom's reading skill is taken out of each place it went, and no command puts it back. |
| `daemon.port` | `7434` | The first port the daemon tries; when another project holds it, the next free three. `--port` still asks for one port exactly. |
| `daemon.dashboard` | `true` | `false` starts the daemon without Usage and Commits, as `--no-dashboard` does. |
| `recording.idleMinutes` | `10` | A session with no event this long, and no tool running, is closed; its next event continues it. Read when a session starts being watched. |
| `recording.maxFileMB` | `1` | A file bigger than this, 1 to 16, has its change recorded as a gap, without its contents. |
| `recording.ignore` | none | Files or folders, from the project's top, never recorded: as `.wisdomignore` (still read too) takes them, with no `*` or `..`. |
| `recording.skipFolders` | none | Folder names skipped anywhere, besides the built-in ones ([limitations](limitations.md#files)), such as `target`, `vendor` or `coverage`. A session's manifest keeps what it was recorded with. |
| `guides.useModel` | `false` | Beta: whether a model writes your commit guides. Off, team mode keeps a plain guide from the record. `wisdom guide model on\|off` writes it, keeping the rest of the file. |
| `guides.model` | `claude-haiku-5-5` | Local mode: the model your commit guides are written with, through your Claude Code. |
| `guides.timeoutSeconds` | `150` | Local mode: how long one guide may take to write, 30 to 300. |
| `guides.turns` | `30` | Local mode: how many steps the Claude Code writer may take reading the sessions, 5 to 60. Fewer is cheaper; too few can leave a guide unwritten. |
| `guides.extra` | none | Local mode: your own words, added after the writer's rules. Wisdom's check of the guide is the same. |

In team mode, `wisdom-team.yaml` decides `guides.model`, `timeoutSeconds`, `turns` and `extra` for
everyone, and these four lines here are ignored (`wisdom doctor` says so): see
[team mode](team.md#the-policy-file). `guides.useModel` stays yours in both modes. Before 0.6.2 it was `guides.on`, which is still read.
| `handoff.longSessionTokens` | `150000` | A session that has used more tokens than this gets a note: a new session starts lighter. |
| `handoff.extra` | none | Your own words, added to every handoff prompt as `This project also asks: …`, before its last part. That part always stands: with `wisdom ask`, change nothing, even if asked above. |
| `agents` | `manual` | Who may confirm a delete: `manual`, only you, at a terminal; `trusted`, also `--yes`, so an agent can. See [who may delete](#who-may-delete). |
| `share.secrets` | `ask` | What `share` and `export` do with what the check finds when no flag says: `ask`, `redact` or `keep`, said in a line when the file chose. |
| `prices.<model>` | the built-in table | Codex cost estimates, `{ input, cached, output }` in US dollars per million tokens. Read when the daemon starts. |

`wisdom connect` also shows Wisdom's handoff prompt and the commit guide prompt in the file, as comments, made by the same code that makes every real one, with example facts.

- **A flag wins** over the file, and the file over the default. Without the file, or with only comments, everything is the default.
- **A mistake is named, never half-read.** With a setting Wisdom does not know (a typo such as `dashbord`), a wrong value or broken YAML, every setting is its default until it is fixed, so recording never stops. Each command that reads the file says why, `connect` says so too, and `wisdom doctor` reports it as a problem. Hooks never read the file.
- **Running `connect` again** refreshes a file that still holds only defaults, so a newer Wisdom's defaults show. A file with a setting of your own is never rewritten.

## Files

```text
wisdom.yaml                    # Your settings for this project (see Settings); git ignores it
.wisdom/
  wisdom.json                  # Marks the project; written by wisdom connect
  daemon.json                  # Local connection details; do not commit
  daemon.log
  dashboard.log
  commits.json, commits.log    # Where Commits listens, and what its builds said
  commits/data/                # Commits' latest build of this machine (rebuilt live)
  ledger.sqlite                # Authoritative capture/record metadata and SQL indexes
  ledger.sqlite-wal            # SQLite may keep sidecar files while running
  ledger.sqlite-shm
  spool/<harness>/<session>/   # Events a hook kept while the daemon was down
  handoffs/<id>.txt, <id>.log  # A background handoff's answer and log
  deleted.json                 # Hashes of deleted sessions' IDs, never recorded again
  backups/<time>/              # Files a repair in Usage changed, as they were before
  harnesses/<harness>/home/    # The harness's own folder: settings with Wisdom's hooks,
                               # login, Codex hook trust, and its native sessions (source of truth)
  harnesses/<harness>/<capture-id>/   # pi, claude-code, codex: one directory per capture
    native-session.jsonl       # Complete native records, byte-preserved
    subagents/agent-<id>.jsonl # Claude Code subagent transcripts
    payloads/<sha256>          # Exact observed arguments/results and patches
```

SQLite is authoritative, and native harness JSONL remains source evidence. Live hook payloads and native records can overlap: one records what the adapter observed, the other preserves what the harness persisted. See [architecture](architecture.md).

To exclude files from observation, add `.wisdomignore` to the project: relative files and directory prefixes, one per line, with `#` comments. It has no glob or negation syntax.

## Colour

`wisdom`, `wisdom --help` and `wisdom doctor` are coloured in a terminal, and plain when their output goes to a pipe, a file or an agent. `NO_COLOR=1` turns colour off, `FORCE_COLOR=1` on. What `glance` and `open` print, and the MCP tool, is never coloured: agents read it.

## Privacy

All generated data stays local. Native transcripts and hook payloads are preserved without redaction and may contain sensitive content. `.wisdom/` also holds each harness's login (such as `.wisdom/harnesses/claude-code/home/.credentials.json`).
`wisdom connect` lists `.wisdom/` in `.git/info/exclude`, your clone's own ignore file, so no file the project shares changes (outside a git repository, in `.gitignore`). That only keeps it out of git. Leave it out of zips, copies, shared drives and synced folders. A copy of `.wisdom/` is a copy of your login.
