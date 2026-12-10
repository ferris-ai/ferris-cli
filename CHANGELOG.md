# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [semantic versioning](https://semver.org).

## [Unreleased]

## [0.2.1] - 2026-12-10

### Added

- The ferris session-start check keeps the installed skills current: a project-state or ferris skill copy that ferris installed from an older version of the package (user-level, and the project's inside a workspace, for each agent) is refreshed when a session starts, by swapping in a complete new copy, and the agent is told once. Upgrading the CLI now updates what the agents read without `ferris install skill`. Folders ferris didn't make, and copies from a newer version, are left alone.
- `ferris api --tools [NAME]` lists the Ferris MCP tools your account can call, or shows one tool's description and inputs, so an agent can find a tool before `ferris api --tool`.

### Changed

- The `ferris` skill is rewritten for agents working in Ferris. It reads where a project stands from its plan items (milestones, requirements, deliverables and their progress notes) before its tasks, explains a task by what it serves, and keeps planned work apart from committed work.
- A new "Working a task to done" section: check what the task waits on, gather its files and what the project knows, put results on the task as attachments, comment only when something real happens, hand it off or finish it with the evidence, then follow it up to its deliverable, milestone and requirement. What the user says about an item goes on that item (with their yes), not only in a comment.
- The skill finds the critical path for the user ("What matters most right now": the next milestone at risk, what holds it, and the user's move on it, with Flow's order placed on it), explains Ferris's agents (the project manager keeps the project's state; a member's assistant works their tasks) and how to work with them, and adds "Keep Ferris informed": a field for one item, a comment for one task, and an uploaded document or update note for anything that spans items or has a source.
- The skill opens with how a session runs (orient, pick the next move on the critical path, work it to done, keep Ferris informed, offer the next move), explains the project manager's part in keeping the project's state, and lists the MCP tools that fill gaps no command covers (issues, documents, whole comment threads, Ferris's notetaker).
- The skill's main file holds how to work; the full command tables, Ferris's agents in detail, local projects, and getting started move to reference files it reads when it needs them (`references/commands.md`, `ferris-agents.md`, `local-projects.md`, `getting-started.md`; the client-task commands join `client-tasks.md`).
- From a test on a real project: the skill links tasks to the app again (the link rules are back in the main file), gives no task counts in a status answer, keeps "what matters most" to three lines, asks before drafting an update note and writes a change made by hand into the note as done, gives Ferris's Flow recommendation first even when it disagrees, and pages a list tool when it reports `has_more` or returns a full page of `limit` items.
- The client-tasks reference says how to check where a client's ask stands (`--requests --json`: not on the portal, not sent, waiting, answered, taken back) and what to do in each case before a reminder or recording an answer, and how to write an ask (one ask per round, questions only when you need a specific answer, how to reply). An update note no longer repeats a source document it goes with.
- "Explaining a task": the skill presents one task in at most four lines, starting with why it matters to the project (the deliverable, milestone or date it moves and what it unblocks), then where it stands, then what the user needs to do with a recommendation. Flow cards follow the same shape.
- The visuals reference picks a form the app can show (an inline visual, a Mermaid flowchart, or a one-line arrow chain that reads fine in any terminal), says when a picture helps, and adds two views: why a task matters (task → deliverable → milestone → date) and the critical path.
- After a compaction, the session-start line offers to write what was decided up as an update for Ferris (the skill's "Keep Ferris informed"), in place of a session note.
- The Flow reference is reorganized: running it with the user, what each kind of card asks, and failures; work cards follow "Working a task to done".

## [0.2.0] - 2026-12-08

### Added

- `ferris link` and `ferris project new` ask once whether to send the local projects' documents to Ferris on their own (`--sync on|off` off a terminal, and `ferris link --sync on|off` to change it). With a yes the session hooks send new and changed documents in the background and say once what went; `ferris project new` sends the waiting ones as the kickoff's files before the app opens. While documents are sent on their own, the session start no longer raises local update reminders or local-vs-Ferris differences. These need the Ferris server release that adds `replace_document_id` and `kickoff` to document uploads.
- `ferris tasks --planned|--committed`, a "planned" tag in task lists, and `ferris task T-n --commit`, `--blockers` and `--history [--since]`.
- `ferris attach T-n FILE [--label]`, `ferris changes` (the plan's change history) and `ferris research` (the project, its software banks and, with `--org`, the organization).
- `ferris invite`, `ferris people add`, `ferris contact add`, `ferris project goal` and `ferris project new`.
- `ferris deliverable|milestone NAME --cancel` (it needs `--yes` off a terminal); a requirement is withdrawn with `--status withdrawn`.
- `ferris milestone NAME` and `ferris requirement NAME` show what is left on their deliverables (owners, blocked tasks and what they wait on, people); `ferris deliverable NAME` adds what it waits on and blocks; `ferris deps` marks deliverables that wait on unfinished ones.
- `ferris task T-n --due none` and `--deliverable none` clear them.
- `ferris upload FILE...` sends files to the project's documents, like the app's Library; a name Ferris already has is skipped with a reason.
- `ferris task new TITLE --client NAME` and `ferris task T-n --client NAME` give a task to a client contact for the client portal. It waits for review: a person on the team sends it in the app. `ferris task T-n --requests` shows what the task asks the client, round by round: each round's answers in the order the questions were asked, with choices joined, files by name and unanswered questions marked, and whether a round waits on the client. `--ask` and `--question` (or `--questions JSON|@file`) write what it asks before it is sent, and on a task the client has answered they ask a follow-up, which goes to the client right away. `ferris task T-n --send` (or `--send` on `task new --client`) sends a client's task as you. `ferris task T-n --unsend` takes a sent task back off the client's portal without telling the client; `--send` sends it again. Anything that reaches or changes what the client sees asks first; `--yes` skips that and is needed off a terminal. These need the Ferris server release with the task request, send and unsend routes.
- These commands need the Ferris server release that adds the plan, change history, relations, commit, attachment and research routes; on an older server they fail with a 404, and `ferris tasks --planned|--committed` says the server does not support it.
- On a terminal, the spinner is a row of colored squares, and `ferris setup` and a first `ferris login` turn a blocky Ferris wheel under the logo. Off a terminal nothing animates.
- `ferris changes` names the items and people a change points at, shows a link between two plan items once, and shows many changes made together (setting up a plan) as one line; `--all` lists each one.
- `ferris flow --list` shows every card at once on a terminal; `ferris flow --list --json` gives each card's headline, why and buttons only.
- `ferris tasks` shows each task's owner, and `--json` gives every assignee's name.
- The ferris skill tells the agent to run `ferris` commands in a terminal the user can see (such as the Claude desktop app's Terminal panel) and open it, so the user can watch and answer prompts.
- The ferris skill helps a new user get going (sign in, link, then the brief and Flow, one step at a time; it may name the command it ran; offering one `Next:` step), lists the common situations of a delivery project and what to run for each (a session record arrives, the client answers, are we on track, what happened this week, before a client call, a new project), says to check a suggested close against the task's done-when and progress note before offering it, to convert JSON's UTC times, and to lead a Flow card with Ferris's recommendation when it differs from an agent's request.
- Saving a session to Ferris: when a conversation decided something about the linked project (scope, dates, who does what, what the client said), the ferris skill has the agent offer once to draft a short session note and upload it on the user's yes. On a linked workspace, Claude Code's compaction keeps those decisions in its summary, and the first line after a compaction reminds the agent of the offer, once a session. The ferris skill also draws `ferris deps` as a map when the app can show pictures, and offers a shareable page only before a client call or team update.
- The ferris skill teaches the CLI and leaves Ferris's own ideas to the Ferris guide: for what a deliverable, Flow, the brief or the client portal means, the agent searches it (`ferris research "<question>" --bank ferris-documentation`) instead of explaining from the skill. Its command table is grouped by area, and the step-by-step for the brief, Flow, writing a client's task and visuals are reference files the agent reads when it needs them. It also says when the local `project-state` project or Ferris holds a project's state.
- The ferris skill has the agent talk about the project, not the tickets: it describes the work and what it does for the project (what it unblocks, who waits on it, which date it moves), cites task numbers in brackets instead of leading with them, and avoids tracker words ("ticket", "close out", "nudge") in the brief, Flow and plan summaries. It links the work it names to its page in the Ferris app, whose address `ferris status --json` now gives as `app`.
- The ferris skill tells the agent to show results as a chart, board, timeline or cards when its app can (plan, tasks, brief, Flow, changes, research, people), reading the values from `--json`, and to keep the text answer too.
- The account commands' `--json` output carries `next: [{command, why}]`, and their text output ends with `Next:` lines.
- A Ferris account, optional: everything else keeps working without one. `ferris login` signs in through your browser (OAuth with PKCE) and keeps the sign-in in the macOS Keychain (Linux: `secret-tool`; otherwise an owner-only file); `ferris logout`, `ferris whoami` and `ferris status` go with it.
- `ferris link`: link a workspace, or a local project on its own, to a Ferris organization and project. `ferris link map` matches local deliverables to Ferris deliverables, so disagreements show up.
- `ferris brief`, `ferris updates`, `ferris tasks`, `ferris task`, `ferris comment` and `ferris search`: your brief, what changed, tasks and their comments, and what the project knows, from the terminal.
- `ferris download`: save a task's attachments (reference files, drafts at their latest version, published files) or the project's published files to this machine. `ferris task` lists a task's attachments, and a draft approved in Flow shows who approved it, and when it was saved again since (this needs the Ferris server release that adds a draft's `version` and `approval` to attachment lists).
- `ferris task new` creates a task, and `ferris task T-n` changes its title, description, priority, due date, deliverable or owner, or cancels it with a reason. `ferris tasks --deliverable` lists one deliverable's tasks; `ferris people` lists who is on the project.
- `ferris plan`: milestones, deliverables by workstream with Ferris's progress notes, and requirements. `ferris deliverable`, `ferris milestone` and `ferris requirement` show one item and change its status or dates. They need a Ferris server with deliverables, milestones and workstreams in its API.
- `ferris flow`: go through your Flow cards one at a time and answer them, including "Not needed".
- `ferris sync`: send a local project's documents to its Ferris project. It lists them first, asks, and sends only files Ferris does not have yet or that changed since they were sent; a changed file replaces its document in Ferris.
- `ferris connect` registers the Ferris MCP server with Claude Code, Codex and Cursor; `ferris api` and `ferris token` call Ferris as you from scripts; `ferris install skill ferris` installs the `ferris` skill for the signed-in commands.
- Signed in, the session-start check ranks what waits on you in Ferris with the local reminders and gives the agent at most one question at session start. Each message also brings news from Ferris once, the tasks it names, and documents Ferris does not have yet.
- `ferris brief` shows a paused project as one line, the next milestone and its progress note, and "(client date)" on a milestone date the client set; a status that already gives the days late isn't followed by them again. `ferris flow` says when a project is paused and shows where each card's task sits in the plan (workstream › deliverable and its open milestones, missed ones marked); `ferris flow --list --json` gives each project's `paused`. The ferris skill says Commit on a planned task only agrees to it (it stays to do). These need the Ferris server release that adds milestones, progress notes and paused projects to the brief and Flow.

### Fixed

- Piping a command into a reader that stops early (`ferris changes | head`) no longer crashes.
- Output is easier to read: long lines wrap under their indent, markdown marks and `@[id]` mentions show as text and names, comments show who wrote them, dates read "Nov 18" everywhere (a timestamp on its local day, not its UTC one), and "What the project knows" shows each fact with its date and file instead of the raw record.
- `ferris brief` no longer shows time to spare as negative days late ("-46 days late"); it shows how the project stands and its target. Its project line reads "Up next:" so it isn't mistaken for a command.
- `ferris changes` separates who from what, writes dates as the rest of the output does, and shows what a long text says now instead of two cut-off copies.
- A project or person name that matches more than one (copies of a project share its name) is listed with short ids instead of the first one being picked; the short id picks one.

### Changed

- Task commands ask Ferris for less. A task number this workspace has seen needs no task list read, and an unseen one is looked up across tasks, issues and approvals at once. `ferris task T-n` searches the project knowledge as soon as the task arrives. Attachments and published files use plain API routes instead of an MCP session. `ferris tasks --mine` reads the project's people once and its mentions alongside the list. `ferris comment --mention` and `ferris search --task` read in parallel, and `ferris research` keeps the project's bank list for an hour so bank searches start with the others.
- The background refresh of a linked project asks Ferris for less: the project's people are read once for the task list and the plan, and an organization-only link reads the organization's projects once an hour. The message news also says what others changed in the plan (deliverables, milestones, requirements, workstreams, the goal), by person.
- `ferris sync` reads the local project's source folders directly instead of the local update's file list, so a new file counts as soon as it lands. A changed file now replaces its document in Ferris instead of being skipped. A file Ferris refuses is reported once and tried again only after it changes, and a sign-in, access or network failure stops the run; the next sync carries on where it stopped.
- The no-network promise now holds when you are signed out. Signed in, the account commands and the session-start check talk to the Ferris API you signed in to; the project-state scripts still never connect to anything.
- Ferris has turned off its schedule forecast for now, so this release has no `ferris forecast` or `--what-if`, and the session-start check no longer reads "what to do next" from it. The ferris skill answers "are we on track?" and "what if X slips" from the milestones, deliverables and `ferris deps --open`, and says Ferris does not forecast dates or run what-ifs now.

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

[Unreleased]: https://github.com/ferris-ai/ferris-cli/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/ferris-ai/ferris-cli/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/ferris-ai/ferris-cli/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ferris-ai/ferris-cli/releases/tag/v0.1.0
