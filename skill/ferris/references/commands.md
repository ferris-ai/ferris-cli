# Commands

The full command tables. Read the table for an area before a command you haven't used this session, or to find a flag.

`ferris <command> --help` gives every flag. Add `--json` when you need to read a result yourself (`tasks`, `task`,
`plan`, `deliverable`, `milestone`, `requirement`, `deps`, `changes`, `research`, `people`, `brief`, `updates`,
`status`). Project commands' JSON holds ids alongside T-numbers and names, and a `next` array of `{command, why}`. Use
`next` to choose the follow-up read; a write in it still needs the user's yes.

## Your day

| The user wants | Run |
|---|---|
| today's brief | `ferris brief` (this project's part of the day) or `ferris brief --all` (the whole day). Read [brief.md](brief.md) first. `--follow` waits for a brief still being written; `--no-prep` only reads |
| Flow: what waits on them, one card at a time | Read [flow.md](flow.md) first. `ferris flow --list`, then `ferris flow answer T-<n> <button>`, with `--input TEXT` or `--person NAME` when the button needs them, and `--reason KEY` for `not_needed` (`--covered-by T-<n>` with `covered_by_task`) |
| their tasks | `ferris tasks --mine` (assigned, mentioning them, or created by them; `--all` for the organization). `ferris tasks` lists the project's open tasks |
| what changed for them | `ferris updates` (`--days N`, `--all`) |

## Tasks

| The user wants | Run |
|---|---|
| one task | `ferris task T-<n>`: the task, its latest comments, attachments and what the project knows about it |
| what it waits on, and what waits on it | `ferris task T-<n> --blockers` |
| what changed on it | `ferris task T-<n> --history [--since DATE]` |
| its files | `ferris download T-<n>` lists them; `ferris download T-<n> <number>` or `--all` saves them here (`--out DIR` elsewhere). A draft comes as its latest saved version, and says who approved it in Flow and whether it was saved again since |
| attach a file | `ferris attach T-<n> FILE --label "<what it is>"` (up to 50 MB) |
| comment | `ferris comment T-<n> "..."` (`--mention NAME` notifies someone). Text that starts with `-` goes after `--`: `ferris comment T-<n> -- "- done"`; an option value that starts with `-` takes `=`: `--resolution="- did x"` |
| change its status | `ferris task T-<n> --status in_progress|review|blocked|completed|pending|backlog` (`completed` needs `--resolution`) |
| change it | `ferris task T-<n>` with `--title`, `--description`, `--priority`, `--due YYYY-MM-DD|none`, `--deliverable NAME|none` or `--owner NAME|me` (the one Responsible) |
| cancel it (only on the user's word) | `ferris task T-<n> --status cancelled --reason "<why it is not needed>"` |
| a new task | `ferris task new "<title>"` with `--deliverable`, `--owner`, `--due`, `--priority`, `--description` as the user gives them |
| tasks of one deliverable | `ferris tasks --deliverable NAME` |
| planned tasks nobody committed to | `ferris tasks --planned`; `ferris task T-<n> --commit` commits one, on the user's word |

## The plan

| The user wants | Run |
|---|---|
| the whole plan | `ferris plan`: milestones, deliverables by workstream with their progress notes, requirements done |
| one item and what is left on it | `ferris deliverable NAME` (what it waits on and blocks, open tasks and owners), `ferris milestone NAME` (its date, days left, what is left on each deliverable), `ferris requirement NAME` (acceptance criteria and what is left) |
| how the plan hangs together | `ferris deps [--requirement R] [--open]`: requirements, the deliverables that meet them, their milestones and tasks done. Long as text: draw it when your app can ([visuals.md](visuals.md)) |
| what changed in the plan | `ferris changes [--since monday|7d|DATE] [--kind milestones,...]` |
| update the plan | `ferris deliverable NAME --status backlog|pending|in_progress|blocked|completed --due DATE --start DATE`, `ferris milestone NAME --status planned|in_progress|met|missed --date DATE`, `ferris requirement NAME --done [--date DATE]`. New plan items are created in the app |
| cancel a plan item (only on the user's word) | `ferris deliverable NAME --cancel --yes` or `ferris milestone NAME --cancel --yes`, after showing what will be cancelled. A requirement: `ferris requirement NAME --status withdrawn` |
| the project's goal | `ferris project goal` shows it; `ferris project goal "<text>"` replaces it, on the user's word |

## People

| The user wants | Run |
|---|---|
| who is on the project (the names `--owner` and `--mention` take) | `ferris people` |
| add someone | `ferris people add NAME|EMAIL` (an organization member onto the project), `ferris invite EMAIL [--role member|admin|viewer]` (into the organization), `ferris contact add "First Last" [--email E] [--title T]` (a client contact). Each on the user's word |

## What the project knows

| The user wants | Run |
|---|---|
| what the project knows about something | `ferris search "<query>"` (`--task T-<n>` for what it knows about one task) |
| research across sources | `ferris research "<query>"`: the project, every software bank it uses (`--bank NAME` for one) and, with `--org`, the organization, by source with citations. Prefer it when the answer may be in product docs or other projects |
| the project's published files | `ferris download artifact` lists them; `ferris download artifact <number>` saves one |

## This folder, documents and projects

| The user wants | Run |
|---|---|
| where this workspace stands | `ferris status` |
| link this folder to Ferris | `ferris link`. It asks once whether to send the local projects' documents on their own; off a terminal pass `--sync on|off` with the user's answer. `ferris link list` shows every linked folder |
| send documents on their own, or stop | `ferris link --sync on|off`. Ask first: they may be client documents |
| send a local project's documents | `ferris sync <local-project> --dry-run`, then `--yes` after the user agrees. A changed file replaces its document |
| one local project belongs to another Ferris project | `ferris link --local <local-project> --project <name>` |
| compare a local project with Ferris | `ferris link map <local-project>` shows local ↔ Ferris deliverable pairs; `--yes` saves them after the user agrees |
| add documents to the project (like the app's Library) | `ferris upload FILE...`, on the user's word. A name Ferris already has is not sent; the user replaces it in the app |
| start a new project | `ferris project new NAME [--client ACCOUNT] [--description TEXT]`: a draft, linked here and opened in the app, where the kickoff is confirmed. With local projects it asks whether to send their documents as the kickoff's files (`--sync on|off` off a terminal) |

## Agents and code

| The user wants | Run |
|---|---|
| connect their agents to Ferris's MCP server | `ferris connect` |
| call Ferris from code | `ferris api /projects` (REST as the user; `ferris api /openapi.json` is the reference: its paths start with `/v1`, which `ferris api` adds itself, so `/v1/projects` is `ferris api /projects`) or `ferris api --tool NAME --args JSON`. In a script the user writes, `$(ferris token)` gives a bearer token; never run `ferris token` on its own, since the token would land in this conversation |

## When no command covers it

Use a command when there is one: it checks that the task was read, formats the result, and ends with `Next:` lines.
For what no command covers, call Ferris's MCP tools as the user with `ferris api --tool NAME --args JSON`.
`ferris api --tools` lists the tools this account can call; `ferris api --tools NAME` shows one tool's description and
inputs. Read those before the first call. A list tool returns one page (often 50 items by default, at most 200). When
it reports `has_more: true`, page with `offset`. When it doesn't, and you got exactly `limit` items, there may be more:
raise `limit` or page with `offset` until a page comes back short. `count` is only the size of the page you got.
Some that fill gaps:

| The user wants | Tool |
|---|---|
| the project's issues (risks, decisions waiting, conflicts) | `list_issues`, `get_issue` |
| the documents Ferris has, and what one says | `list_documents`, `get_document_summary`, `get_document` |
| a task's whole comment thread (`ferris task` shows the latest) | `list_task_comments` |
| edit or delete their own comment | `update_task_comment`, `delete_task_comment`. Deleting a comment also removes the replies under it: check `list_task_comments` and name them when you show the change |
| Ferris's notetaker in a meeting, so its transcript reaches the project | `add_ferris_to_meeting` |
| the project's client contacts | `list_project_contacts` |

The rules for every write still hold: read the task with `ferris task T-<n>` before a tool changes it (the tools don't
check for you), show the change, and call it on the user's yes. When a tool isn't in `ferris api --tools`, this
account can't use it: say so, and point to the app.
