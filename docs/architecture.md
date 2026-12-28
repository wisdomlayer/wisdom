# Architecture

```text
Pi extension ─────┐
Claude Code hooks ┼ local HTTP ── daemon ── SQLite
Codex hooks ──────┘                │
                 ledger (glance/open) · Usage views
                                 │
                  CLI / MCP (agents) · Usage and Commits (people)
```

Harness adapters send events to a local daemon, which stores them in SQLite beside byte-preserved copies of each harness's own session files. Agents and people read the same evidence through different views. Sessions imported from share files are kept as separate read-only stores, and each read goes to the store that holds the session. To read the code in order, start with [development](development.md#reading-the-code).

## Storage

Node 24's built-in `node:sqlite` supplies `DatabaseSync`. There is no ORM or extra
database service. The daemon remains the single writer and the only reader.

```text
Harness adapters (Pi extension, Claude Code/Codex hooks) + native JSONL + workspace observations
                     |
              Captures / Ledger
                     |
          .wisdom/ledger.sqlite
                     |
   ledger (glance/open)   Usage views
                     |
     HTTP /ledger: CLI, MCP    HTTP /view: Usage

.wisdom/wisdom.json                                           (marks the project; written by wisdom connect)
.wisdom/spool/<harness>/<session>/<event>.json                (events a hook kept while the daemon was down)
.wisdom/handoffs/<handoff>.txt, .log                          (a background handoff's answer and log)
.wisdom/harnesses/<harness>/home/                             (the harness's own files: settings with Wisdom's hooks, login, native sessions, the source of truth)
.wisdom/harnesses/<harness>/<capture>/native-session.jsonl    (native evidence)
.wisdom/harnesses/<harness>/<capture>/payloads/<sha256>       (hook bodies / patches)
.wisdom/harnesses/claude-code/<capture>/subagents/agent-<id>.jsonl

```

## Tables

The executable DDL is in [database.ts](../src/storage/database.ts). SQLite `user_version=1`
is the database layout version; record `schemaVersion=1` and the daemon's
`captureApi` (checked by clients before they record or read) describe different contracts.

| Table | Columns | Purpose |
| --- | --- | --- |
| `captures` | `id` PK, `session_id`, `workspace_root`, `manifest`, `recovery_gaps` | Capture lifecycle, workspace/session identity, scope and recorded recovery notes. Manifest and gaps are JSON strings. |
| `records` | `revision` integer PK autoincrement, `id` unique, `capture_id` FK, `seq`, `type`, `parent_id`, `request_id`, `tool_call_id`, `tool_name`, `source_entry_id`, `path`, `role`, `is_error`, `observation_id`, `body` | Immutable evidence metadata and indexed relationship columns; `body` preserves the complete JSON envelope, including optional fields. |

Constraints enforce `(capture_id,seq)` and `(capture_id,observation_id)` uniqueness.
Repeated observation IDs are acknowledged without recording another hook event.

Wisdom copies a native file only if it is that harness's file for that session: its
first line is a JSON object and none of its first 200 lines names another session
(`source-incompatible` otherwise). If the harness rewrites its file shorter, the copy
keeps every byte already read, a `source-rewritten` gap is recorded, and copying goes on
from the file's new end; the manifest's `sourceShift` holds the difference between the
read position and the copy's size, so it survives a restart.
Indexes support workspace/session selection and capture-scoped type, tool,
request, parent, source, and path traversal. `is_error` uses nullable 0/1.
The JSON envelope holds `dataRef`, `patchRef`, native byte offsets/lengths,
file hashes, operation, active tool IDs, attribution, summary, and timestamps.
This keeps optional evidence extensible without introducing a table per event kind.

Payloads are written before their metadata reference is committed. The recorder
uses WAL, foreign keys, a 5-second busy timeout, and SQLite FULL synchronous
commits. Native mirror and payload writes are separate filesystem operations,
not one atomic transaction with SQLite; they do not have an explicit fsync
guarantee. A crash can leave an orphan payload or unindexed mirror bytes. Such
mirror mismatches stop further copying and appear in recovery coverage. Missing
payloads appear as `unreadable` when read. Do not infer complete evidence after interruption.

## Storage and backup

SQLite is authoritative. New captures store metadata only in the database, and
write native mirrors and payload files under their capture directory. The ledger reads records as they are; a
change to how evidence is shown never rewrites stored evidence.

Stop the daemon before copying the **whole data directory** for a coherent backup.
Do not copy just `ledger.sqlite` from a running WAL database. Native transcripts
cannot recreate missing hook events or exact file observations, so deleting the
database is not a rebuild strategy.

Recording captures become interrupted after daemon restart because the in-memory
workspace baseline cannot be safely reconstructed as if no time had passed.
The session's next hook event continues it, with a gap for the time in between; events kept in the spool meanwhile are recorded first. Old captures remain readable.

## Commit data and the team's store

Commit records, commit links, pushed sessions and the deletion list are Wisdom's commit data. Code reads and changes them only through [commit-data/](../src/commit-data/), and exchanges them with the team only through [team-store/](../src/team/team-store/). The rules about them (which copy of a record wins, what the team check says, which steps made a commit) are plain functions in [commit-rules/](../src/commit-rules/) that touch no storage.

```text
team.ts · githooks.ts · relink.ts · visualizer      what to move and when; rules from commit-rules/
        │                                  │
commit-data/ (this clone)          team-store/ TeamRemote (the team's copy)
        │                                  │
git-refs.ts: refs/wisdom/*          git-remote.ts: refs/wisdom/<repoId>/* on the remote
```

Every item has versions. A change names the version it builds on and is refused, all or none, if that version moved; whether one version builds on another is asked of the store (`descends`), not of git. Items sit in scopes: this clone's own and the team's copy fetched here (records, links, sessions), `final` for records (the record as its passing guide was first seen on the team's remote, which a later guide never replaces), and one own deletion list. `TeamRemote` only moves versions: `index` (what the team holds), `bring` (only what is in question), `bringAll` (only for team delete, prune and the team's Commits build) and `send`, which throws `SendFailed` when the team's copy moved, so team.ts settles and retries as it always did. A store may also offer `read`, which answers one `glance` or `open` with its text; it is asked only for a session nothing here matches ([ask.ts](../src/team/team-store/ask.ts), called by `readLedger`), and the git store has none. `store:` in `wisdom-team.yaml` picks the store; `git` is the default and the only one this package ships; another is found in the add-on package, installed beside Wisdom, by each process that needs it ([index.ts](../src/team/team-store/index.ts)). A store that is not git carries a version's contents with the repositories' `objects` and `receive`, so a version received is the same version. Questions about the code itself (commits, diffs, patch-id, branch heads, the team file in a tree) always ask git directly.

## Reading the implementation

The source is grouped by domain, so a change to one usually stays in one folder. Imports
between folders follow one direction where possible: `core` and `storage` know nothing of
the others; `record` writes evidence; `read` only reads it; `service` ties them together.
`commit-rules` and `session-model` know nothing of storage; `commit-data` is the only folder
that knows where commit data is kept, and `team/team-store` the only one that knows where the team keeps it.

| Folder | Domain | Files |
| --- | --- | --- |
| [src/](../src/) | Entry points. Installed hooks and the npm package point here, so these stay put. | [bin.ts](../src/bin.ts) checks the Node version, then runs a plain `glance` or `open` through [read-command.ts](../src/read-command.ts), which loads only what a read needs, and anything else through [cli.ts](../src/cli.ts), every command. [library.ts](../src/library.ts) is what other programs import as `@wisdomlayer/wisdom/read` ([library](library.md)). |
| [core/](../src/core/) | Shared types and small helpers. | [schema.ts](../src/core/schema.ts) wire validation and record/manifest types; [paths.ts](../src/core/paths.ts) data folders, harness homes, worktrees; [settings.ts](../src/core/settings.ts) `wisdom.yaml`, its defaults and checks ([settings-schema.ts](../src/core/settings-schema.ts)); [content.ts](../src/core/content.ts) surface text extraction; [add-on.ts](../src/core/add-on.ts) the add-on package and its one command group. |
| [storage/](../src/storage/) | Where evidence lives. | [database.ts](../src/storage/database.ts) DDL, indexed lookups, request links; [ledger.ts](../src/storage/ledger.ts) payloads, native byte copying; [store.ts](../src/storage/store.ts) `SessionStore`, what the read layer needs; [session-files.ts](../src/storage/session-files.ts) `SessionFiles`, the one way readers reach a session's payloads, transcript copy and subagent files (its folder by default; recording writes the folder directly); it opens a transcript once per read, and remembers up to 32 MB of payloads read lately, each checked against the disk before it is used and all forgotten on a deletion; [evidence.ts](../src/storage/evidence.ts) body cache and the version boundary. |
| [record/](../src/record/) | Turning hook events into records. | [captures.ts](../src/record/captures.ts) recording lifecycle and hook/file coordination; [workspace.ts](../src/record/workspace.ts) file baselines and patches. |
| [read/](../src/read/) | What agents, Usage and Commits read. Changes here follow [policy](policy.md). | [discovery.ts](../src/read/discovery.ts) the ledger (glance, open, search, commits, positions, the ceiling); [given.ts](../src/read/given.ts) a commit's reply from records and links another program hands over; [search.ts](../src/read/search.ts) the in-memory word index behind `glance --search`; [conversation.ts](../src/read/conversation.ts) one turn in recorded order; [views.ts](../src/read/views.ts) the dashboard's `/view`; [stats.ts](../src/read/stats.ts) counts and token usage; [markdown.ts](../src/read/markdown.ts) `wisdom export`; [prices.ts](../src/read/prices.ts) cost estimates. |
| [service/](../src/service/) | The background service and talking to it. | [daemon.ts](../src/service/daemon.ts) local HTTP and lifecycle; [client.ts](../src/service/client.ts) finding, calling and starting it; [contract.ts](../src/service/contract.ts) what a client needs to know of it, so a hook never loads the daemon ([modules.test.ts](../test/modules.test.ts)); [mcp.ts](../src/service/mcp.ts) the MCP tool; [dashboard.ts](../src/service/dashboard.ts) starts Usage, the session viewer in [dashboard/](../dashboard/); [commits.ts](../src/service/commits.ts) starts Commits on this machine. |
| [setup/](../src/setup/) | Installing, checking and repairing. | [connect.ts](../src/setup/connect.ts) `connect`/`disconnect` and keeping `.wisdom/` out of git; [doctor.ts](../src/setup/doctor.ts) the health check; [repair.ts](../src/setup/repair.ts) repair with backups. |
| [sessions/](../src/sessions/) | Operations on one session. | [handoff.ts](../src/sessions/handoff.ts) `wisdom handoff`; [clone.ts](../src/sessions/clone.ts) `wisdom clone`. |
| [read-filters/](../src/read-filters/) | Opt-in filters on what an agent reads ([policy](policy.md), rule 2): never by default, every change labelled, `--raw` always whole. | [types.ts](../src/read-filters/types.ts) a filter's contract; [load.ts](../src/read-filters/load.ts) finding filters by name (built in, the add-on package, a company's own files after `wisdom team trust`); [apply.ts](../src/read-filters/apply.ts) running them, with the label and the fallback when one fails; [builtin/test-failures.ts](../src/read-filters/builtin/test-failures.ts) the one built in. |
| [session-model/](../src/session-model/) | A session as named items and the links between them; read by filters. | [session.ts](../src/session-model/session.ts) the item kinds (request, response, thinking, toolCall, change, subagent, internal, gap, usage) built from an assembled turn; [links.ts](../src/session-model/links.ts) the links (answers, called, changed, produced, committed), each with its basis. |
| [share/](../src/share/) | Sessions leaving or arriving as files. | [share.ts](../src/share/share.ts) writing a share file, after the secret check; [sharefile.ts](../src/share/sharefile.ts) its format, reading it back and the checks on it; [secrets.ts](../src/share/secrets.ts) secret patterns and redaction; [shared.ts](../src/share/shared.ts) imported copies (shares imported by hand, sessions a team fetch brought), names, and routing reads to them. |
| [team/](../src/team/) | Commits and [team mode](team.md). | [hookfiles.ts](../src/team/hookfiles.ts) the git hook files (installed, removed, checked) and [hookrepair.ts](../src/team/hookrepair.ts) putting them back in a team repository when they are missing; [commits.ts](../src/team/commits.ts) matching a commit's pieces to recorded steps, and the record format; [watch.ts](../src/team/watch.ts) noticing commits in local mode; [githooks.ts](../src/team/githooks.ts) team mode's four git hooks, their background job and the links outbox; [links.ts](../src/team/links.ts) commit links (a rewritten commit to the commits it came from); [clean.ts](../src/team/clean.ts) `wisdom team clean`, fetched sessions off this machine; [relink.ts](../src/team/relink.ts) `wisdom team relink`, `team sync` and the CI workflow; [checkrun.ts](../src/team/checkrun.ts) the check's result as that check run and the job's summary; [writer.ts](../src/team/writer.ts) the guide writer (a cheap model through Claude Code, or a configured command); [guides.ts](../src/team/guides.ts) checking a guide, and the person's on/off switch; [gitrefs.ts](../src/team/gitrefs.ts) hidden refs, link lines and the policy file; [team.ts](../src/team/team.ts) push, fetch, delete, prune, the CI check; [team-store/](../src/team/team-store/) the team's store, the one door every exchange with it goes through ([types.ts](../src/team/team-store/types.ts) `TeamRemote`, [git-remote.ts](../src/team/team-store/git-remote.ts) the default on the team's git remote, [index.ts](../src/team/team-store/index.ts) choosing one by `store:`). [storage/readstore.ts](../src/storage/readstore.ts) lets those hook processes read recordings while the daemon writes. |
| [visualizer/](../src/visualizer/) | Commits: the commit visualizer's data, on this machine and for a team. The app itself is [visualizer/](../visualizer/), which reads only these files. | [contract.ts](../src/visualizer/contract.ts) the JSON files and their shapes; [build.ts](../src/visualizer/build.ts) the builder, re-running each step's and guide's check; [evidence.ts](../src/visualizer/evidence.ts) sessions and checks from any store, the team's from fetched share files; [github.ts](../src/visualizer/github.ts) pull requests and usernames for a build; [local.ts](../src/visualizer/local.ts) and [serve.ts](../src/visualizer/serve.ts) Commits on this machine, live (started by [service/commits.ts](../src/service/commits.ts)); [ci.ts](../src/visualizer/ci.ts) `commits build` and the team's CI file; [gate.ts](../src/visualizer/gate.ts) the deployed dashboard's GitHub sign-in; [site.ts](../src/visualizer/site.ts) the deployable site; [vercel.ts](../src/visualizer/vercel.ts) removing older deployments; [deploy.ts](../src/visualizer/deploy.ts) `commits deploy`; [rebuild.ts](../src/visualizer/rebuild.ts) a rebuild after a team delete. |
| [commit-data/](../src/commit-data/) | Wisdom's commit data: records, links, pushed sessions, the deletion list. | [store.ts](../src/commit-data/store.ts) the contract a place that keeps them implements (versions, scopes, all-or-none changes, `descends`, `objects`/`receive`); [git-refs.ts](../src/commit-data/git-refs.ts) the default, hidden refs in the developer's own clone; [index.ts](../src/commit-data/index.ts) the four kinds over any store (`commitData`, `commitDataOver`). |
| [commit-rules/](../src/commit-rules/) | Rules on plain values, with no storage. | [records.ts](../src/commit-rules/records.ts) which copy of a record wins (`settleRecord`, `settleFinal`); [check.ts](../src/commit-rules/check.ts) what the team check says about one record (`checkRecord`); [attribution.ts](../src/commit-rules/attribution.ts) a commit's record from the recorded steps (`attribute`). |
| [session-log/](../src/session-log/) | A session as a log that only grows, the format a store keeps a pushed session in: segments chained by hash, and markers on them. Not used by any command yet; joined, a chain gives exactly what a share file holds. | [segment.ts](../src/session-log/segment.ts) a segment (the records, transcript bytes, payloads and subagent bytes added since the last one), cutting one from a session, joining a chain and checking every link, and `Redactor`, which redacts one segment at a time and keeps records pointing at their redacted lines; [marker.ts](../src/session-log/marker.ts) a point on the chain (up to a turn), and the session up to it. |
| [git-host/](../src/git-host/) | The service that hosts the repository, never git itself. GitHub is the only host. | [index.ts](../src/git-host/index.ts) `GitHost` and `gitHost`, what the rest of Wisdom uses; [github.ts](../src/git-host/github.ts) everything asked of GitHub's API (pull requests, their commits, linked issues, whether the repository is public, whether a person may read it) and its one write, the check run. The deployed gate ([gate.ts](../src/visualizer/gate.ts)) keeps its own copy of the read rule, as it ships as one file. |
| [harnesses/](../src/harnesses/) | One folder per agent; the core reaches them only through [index.ts](../src/harnesses/index.ts). | [types.ts](../src/harnesses/types.ts) the adapter contract; [launch.ts](../src/harnesses/launch.ts) what adapters share (finding a harness, hook commands, the skill); [pi/](../src/harnesses/pi/), [claude-code/](../src/harnesses/claude-code/) (run by [integrations/claude-code/hook.mjs](../integrations/claude-code/hook.mjs)), [codex/](../src/harnesses/codex/) (see [harnesses](harnesses.md#codex)). |

A read runs synchronously in the daemon's event loop, so no hook append interleaves
with it, and every read filters by version, so a continuation sees the same evidence.
A glance reads one capture's structural records and the inputs' bodies; opening a turn
reads that turn's records and bodies. Capture manifests and live file baselines are in
memory. Large bodies are read whole before the response is cut at the ceiling. These are
explicit scalability limits, not a claim of unlimited read performance.
