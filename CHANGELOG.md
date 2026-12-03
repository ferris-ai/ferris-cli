# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org).

## [Unreleased]

### Added

- A Ferris account, optional: everything else keeps working without one. `ferris login` signs in through your browser (OAuth with PKCE) and keeps the sign-in in the macOS Keychain (Linux: `secret-tool`; otherwise an owner-only file); `ferris logout`, `ferris whoami` and `ferris status` go with it.
- `ferris link`: link a workspace, or a local project on its own, to a Ferris organization and project. `ferris link map` matches local deliverables to Ferris epics, so disagreements show up.
- `ferris brief`, `ferris updates`, `ferris tasks`, `ferris task`, `ferris comment` and `ferris search`: your brief, what changed, tasks and their comments, and what the project knows, from the terminal.
- `ferris download`: save a task's attachments (reference files, drafts at their latest version, published files) or the project's published files to this machine. `ferris task` lists a task's attachments.
- `ferris flow`: go through your Flow cards one at a time and answer them, including "Not needed".
- `ferris sync`: send a local project's documents to its Ferris project. It lists them first, asks, and sends only files Ferris does not have yet; a file that changed since it was sent is listed so you can replace it in the app.
- `ferris connect` registers the Ferris MCP server with Claude Code, Codex and Cursor; `ferris api` and `ferris token` call Ferris as you from scripts; `ferris install skill ferris` installs the `ferris` skill for the signed-in commands.
- Signed in, the session-start check ranks what waits on you in Ferris with the local reminders and gives the agent at most one question at session start. Each message also brings news from Ferris once, the tasks it names, and documents Ferris does not have yet.

### Changed

- The no-network promise now holds when you are signed out. Signed in, the account commands and the session-start check talk to the Ferris API you signed in to; the project-state scripts still never connect to anything.

## [0.1.0]

First public release.

### Added

- `ferris setup`: a guided first run that checks Node and Python, finds Claude Code, Codex and Cursor, installs the skill, starts a project and turns on reminders.
- `ferris install skill` / `ferris uninstall skill` for Claude Code, Codex and Cursor, in user or project folders.
- `ferris new project-state`: create a project workspace from a folder of documents or a `units.jsonl`.
- `ferris profiles`, with the built-in `delivery` and `general` profiles and custom ones.
- `ferris doctor`: checks Node, Python, each agent's skill and reminders, profiles and the workspace.
- `ferris state` and `ferris watch`: the engine steps, reminder hooks, project context skill and tips the agent runs.
- The project-state skill: evidence-checked state with version history, an HTML report and a `brief.md` per project.
- Reminders: at session start the agent hears when a project has new documents, or that a new project isn't tracked yet. An update records a new document as seen only once it is in the workspace; `ferris watch mark --force FILE` records a file with nothing to track.
- The HTML report: "Where things stand" (the agent's summary, with links to the facts behind each line), a timeline of how each fact changed, what the latest batch changed with removed and added words marked, a dependency graph by scope, and the current state with filters and search.

[Unreleased]: https://github.com/ferris-ai/ferris-cli/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ferris-ai/ferris-cli/releases/tag/v0.1.0
