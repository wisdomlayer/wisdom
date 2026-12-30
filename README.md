# Wisdom

<p align="center">
  <img src="docs/assets/banner.png" alt="A commit is the end of a conversation. One agent session, from the first request to the commit. First request: email them every morning at 9 until they pay, and lock their account once they're 14 days late; the agent builds emails and lock in 8 steps. Second request: take the lock out, northwind pays 3 weeks late every single month and they're our biggest customer; the agent takes the lock out in 4 steps. Third request: good, commit it. Git keeps the final code and a message. Wisdom keeps every request, step and change, linked to the commit." width="1000">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@wisdomlayer/wisdom"><img src="https://img.shields.io/npm/v/%40wisdomlayer%2Fwisdom?style=flat-square&label=npm&labelColor=0d0f0e&color=1f8a4f" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-1f8a4f?style=flat-square&labelColor=0d0f0e" alt="License: Apache 2.0"></a>
  <a href="https://wisdomlayer.github.io/wisdom-docs/"><img src="https://img.shields.io/badge/docs-read-1f8a4f?style=flat-square&labelColor=0d0f0e" alt="Documentation"></a>
</p>

Wisdom keeps the reason for a change with the commit that made it. It records your sessions with Claude Code, Codex and Pi, and connects each commit to the requests behind it. When someone later asks why the code is the way it is, you or your agent can look it up.

It is open source, and it runs on your own machine.

[Why it matters](#why-it-matters) · [What it gives you](#what-it-gives-you) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Questions](#questions) · [Limits](#limits)

## Why it matters

When an agent writes the code, the reasons are in the conversation: what you asked for, what you changed your mind about, what was tried and dropped. The commit keeps the result, and nothing leads from it back to that conversation.

Take the session in the picture. Someone asks for late accounts to be locked, then drops the idea because of one customer. The commit message is *"Email customers about overdue invoices every morning"*. Months later, a teammate notices that late accounts are never locked. The code shows that, but nothing in the commit says why, so the next person or agent may well add the lock back.

With the session kept and linked to the commit, the answer is one lookup away:

<p align="center">
  <img src="docs/assets/find-the-reason.png" alt="Five ways back to the reason: ask your agent why late accounts aren't locked; from a line of code, git blame, then glance --commit; from a commit, wisdom glance --commit 9c983e2; from a file, wisdom glance --file src/overdue.ts; from a few words, wisdom glance --search lock account. All lead to request 2 of 3 in Karan's Claude Code session: take the lock out, northwind pays 3 weeks late every single month and they're our biggest customer. Below it are the agent's four steps, one of them failed, and its reply." width="1000">
</p>

## What it gives you

- **Old code you can question.** Get from a line, a commit or a file to the request behind it, in the words it was asked in.
- **Reviews that start from the request.** See which step of which session made each part of a commit, and check it against what was asked. Parts that no session explains say `not recorded`.
- **Agents that know what came before.** Your agents can read every recorded session, whichever agent made it. Codex can read what Claude Code did, and the other way round.
- **Work you can pass on.** Hand a session to another agent, which reads it first, so you don't explain the work again.
- **A team that sees the same history, if you want that.** The sessions behind your commits can travel through the git remote you already use. This is off until you turn it on.

**When you may not need it.** If your team already writes its reasons down in commit messages or design notes, those are still the better place for them. Wisdom is for the reasons nobody wrote down. It also can't add a reason that nobody gave: if a request doesn't say why, the record won't either.

## Quick start

You need Node.js 24 or newer.

```sh
npm install -g @wisdomlayer/wisdom
cd your-project
wisdom connect
```

Start `claude`, `codex` or `pi` in the project as usual, with your own login. Codex asks you to trust the project and approve Wisdom's hooks once, in `/hooks`; Pi asks you to trust the project.

After some work, ask your agent why something is the way it is, or look yourself:

```sh
wisdom glance                    # your sessions, newest first
wisdom glance --commit HEAD      # which steps made a commit
wisdom open t2 --capture latest  # the second request of the newest session, in full
wisdom view                      # the addresses of the browser pages
```

In the browser, a commit opens next to the session behind it:

<p align="center">
  <img src="docs/assets/screenshots/commit.webp" alt="A commit in Wisdom's Commits page. Its two files each name the steps that made them. Beside it is the session: the request to take the lock out, the commands and edits that followed, and the agent's reply." width="1000">
</p>

To stop recording, run `wisdom disconnect`. Your recordings are kept, unless you add `--delete`. [Uninstalling](docs/installation.md#uninstall) takes Wisdom out of every project.

## How it works

<p align="center">
  <img src="docs/assets/how-it-works.png" alt="1, Record: the hooks of Claude Code, Codex or Pi report each request and step as it happens, into .wisdom/. 2, Connect: at each commit, every part is matched to the step that wrote it. 3, Read: the same record in the terminal, in the browser and for your agent. All of this stays on your machine; sharing with your team, through your own git remote, is a separate choice." width="1000">
</p>

1. **Record.** Your agent's own hooks send each request, tool call and result to a small service on your machine. It saves them in the project's `.wisdom/` folder, with a diff of the file changes it sees.
2. **Connect.** When you commit, Wisdom compares the committed files with the recorded changes, and notes which step made each part. The match is by exact content, not by file name or a model's guess.
3. **Read.** You read it in the terminal or the browser. Your agents get a skill that teaches them two commands: `glance` for an outline, `open` for one step in full.

Nothing is summarised, and gaps are marked where they happen. More in the [usage guide](docs/usage.md) and the [architecture](docs/architecture.md).

| Agent | Tested with | Good to know |
| --- | --- | --- |
| <img src="dashboard/assets/icons/claude-code.svg" alt="" width="20" height="20" align="absmiddle"> &nbsp;[Claude Code](https://code.claude.com) | 2.1.319 | Start it in the project's top folder |
| <img src="dashboard/assets/icons/codex.png" alt="" width="20" height="20" align="absmiddle"> &nbsp;[Codex CLI](https://developers.openai.com/codex) | 0.166.0 | Needs 0.164.0 or newer, and its hooks approved once |
| <img src="dashboard/assets/icons/pi.svg" alt="" width="20" height="20" align="absmiddle"> &nbsp;[Pi](https://pi.dev) | 1.2.0 | Start it in the project's top folder |

## Questions

**Does anything leave my machine?**
Not by default. A recording leaves only when you share or export it, or push after turning on team mode. When an agent reads a session, what it reads goes to that agent's model provider, like any file it opens.

**What about secrets in my sessions?**
The recording is exact, so if a key was printed, it is in `.wisdom/`. Git ignores that folder, but treat it like a password. Before anything is shared or pushed, Wisdom looks for keys, tokens, passwords and email addresses. It finds the shapes it knows, and can miss others.

**Does it use a model, or cost tokens?**
Recording and search use no model. When your agent reads a session, that counts toward its usual usage. One option, off by default and in beta, has a model write a short guide to each commit through your own Claude Code.

**Can it slow down or block my agent?**
It never blocks one. Each hook waits for an answer from the service on your machine. If the service is down or takes over 10 seconds, the event is saved to disk and the agent carries on.

**My agent already keeps its transcripts. Why this?**
A transcript has no link to the commits that came out of it, and each agent keeps its own format. Wisdom adds that link, and one way to search and read all three.

**How is it different from an observability tool?**
Those trace an agent's calls, so you can watch cost and errors. Wisdom starts from the code: which request led to this change, and why.

More on this in [privacy](https://wisdomlayer.github.io/wisdom-docs/concepts/privacy/).

## With a team

In team mode, `git push` also sends the sessions behind your commits to your own git remote, as hidden refs and never on a branch. Teammates bring them in with `wisdom team fetch`, and their agents can read them too. Commits keep their sessions through amends and rebases, and through squash merges on GitHub with a small CI job.

Anyone who can read the repository can read the sessions pushed to it. In a public repository, that is everyone.

A maintainer turns it on with `wisdom connect`. See [team mode](docs/team.md).

## Limits

Wisdom is at an early stage. It is tested on Windows, macOS and Linux. Before you rely on it:

- It knows only what it recorded. Commits from before you connected a project have no session behind them.
- It records Claude Code, Codex and Pi, and no other agent yet.
- Search matches words, not meaning.
- When two agents work in the same folder, it can't always tell whose change was whose. It then lists every session that saw the change.
- Team mode is tested with GitHub, not yet with GitLab.

The full list is in [limitations](docs/limitations.md), and what is planned is in the [roadmap](docs/roadmap.md).

## Documentation

The [documentation site](https://wisdomlayer.github.io/wisdom-docs/) has guides and examples. In this repository:

[Installation](docs/installation.md) · [Commands and settings](docs/usage.md) · [Agents](docs/agents.md) · [Team mode](docs/team.md) · [Architecture](docs/architecture.md) · [All docs](docs/index.md)

## Contributing

Bug reports and questions are welcome in [issues](https://github.com/wisdomlayer/wisdom/issues). Please leave recorded sessions out of them. To work on the code:

```sh
git clone https://github.com/wisdomlayer/wisdom.git && cd wisdom
npm ci && npm test
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) first; it says which checks your change needs. Coding agents should start with [AGENTS.md](AGENTS.md).

## License

[Apache 2.0](LICENSE)
