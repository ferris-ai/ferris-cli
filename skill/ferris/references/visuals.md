# Show results as pictures

A picture helps when the answer is a shape: a chain of things waiting on each other, a timeline, a map of what meets
what. It doesn't help for a single fact. Draw one when:

- a chain has three or more steps (this task → what it unblocks → the milestone → the date), or
- several things wait on one item, or one item waits on several, or
- the user asks for an overview (the plan, the dependencies, the week's changes).

The text answer always comes first and stands on its own. The picture backs it up; the user may not be able to see it.

## Pick the form your app can show

Use the first one your app supports:

1. **An inline visual** (for example the Claude desktop app's inline charts and diagrams): a real flowchart, timeline
   or board next to the chat. Draw it without asking.
2. **A Mermaid flowchart** in a fenced `mermaid` block, where your app renders Markdown diagrams (many chat panes and
   editors do). Keep it to a dozen nodes or fewer.
3. **A plain arrow chain** everywhere else, including a bare terminal. One line per chain, which reads fine as text:

   ```
   Priya's practice (T-8, T-9) → Workflow sign-off → Prep for Go Live, Jan 7 → Go-live, Jan 15
   ```

   For a short tree, indent with `↳`, one item per line. Never draw boxes with ASCII art: it breaks in narrow panes
   and screen readers.

When you aren't sure what your app shows, use the arrow chain.

A published page with its own link (an artifact the user could share) is different: offer one only when the user is
getting ready for a client call or a team update, and make it only on their yes.

## Views

### Why a task matters

For [Explaining a task](../SKILL.md#explaining-a-task): the task, what it unblocks, the deliverable it completes, the
milestone and its date. Mark what is late or blocked. Build it from `ferris task T-<n> --blockers` (what waits on it),
`ferris deliverable NAME` and `ferris milestone NAME`.

```mermaid
flowchart LR
  A["Priya's practice<br/>T-8, T-9 · due Nov 20 · late"] --> B["Billing and ePayments<br/>in progress"]
  B --> C["Workflow sign-off<br/>no date"]
  C --> D["Go-live<br/>Jan 15 · client date"]
```

### The critical path

For [What matters most right now](../SKILL.md#what-matters-most-right-now): the next milestone at risk, the chain that
holds it, and the user's own move on that chain, marked "your move". One chain, not the whole plan.

### The plan and its dependencies

- `ferris deps`: a map of requirements → deliverables → milestones, colored by status, with each deliverable's due
  date. Mark a requirement no deliverable meets and a deliverable past its due date; those are what the user needs to
  see.
- `ferris plan`, `ferris milestone`, `ferris requirement`: milestones on a timeline, deliverables by workstream with
  their status, what is left and what it waits on.

### Other results

- `ferris tasks`: a board by status or owner, or a due-date timeline.
- `ferris brief`, `ferris updates`, `ferris flow`: what needs the user today as a short list of cards, with the
  question each one asks.
- `ferris changes`, `ferris task T-n --history`: what changed per day, by person or agent.
- `ferris research`, "What the project knows": the findings as a dated timeline with the file each came from.
- `ferris people`: the team, client contacts and agents with their roles.

## Getting it right

- Read values from the command's `--json` so dates, names and statuses are exact, not retyped from the text.
- Label each node by what the work is, with its T-number as a small tag; never ids. Write people by name.
- Show status and dates on the nodes, and mark what is late, blocked or waiting on the client. A picture of a plan that
  hides the problem is worse than none.
