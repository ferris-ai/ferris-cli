# Show results as pictures

When your app can show a chart, diagram, table or small page next to the chat (for example the Claude desktop app's
inline visuals or an artifact), use it to translate what a command returns into something easier to take in than
terminal text. Pick the form that fits what the user asked, for example:

- `ferris forecast`: the finish range (likely, fairly sure) against the target, each deliverable's range against its
  due date, and the tasks that move the date most.
- `ferris deps`: a map of requirements → deliverables → milestones, colored by status, with each deliverable's due
  date and tasks done. Mark a requirement no deliverable meets and a deliverable past its due date; those are what the
  user needs to see.
- `ferris plan`, `ferris milestone`, `ferris requirement`: milestones on a timeline, deliverables by workstream with
  their status, what is left and what it waits on.
- `ferris tasks`, `ferris task`: a board by status or owner, a due-date timeline, or one task as a card (owner, due,
  blockers, attachments, the comment thread with who said what).
- `ferris brief`, `ferris updates`, `ferris flow`: what needs the user today as a short list of cards, with the
  question each one asks.
- `ferris changes`, `ferris task T-n --history`: what changed per day, by person or agent.
- `ferris research`, "What the project knows": the findings as a dated timeline with the file each came from.
- `ferris people`: the team, client contacts and agents with their roles.

Draw these inline without asking. A published page with its own link (an artifact the user could share) is
different: offer one only when the user is getting ready for a client call or a team update, and make it only on
their yes.

Read the values from the command's `--json` output so dates, counts and names are exact, not retyped from the text.
Label each task or deliverable by what the work is, with its T-number as a small secondary tag, never ids; write a
mention as the person's name. Keep the text answer as well: the picture
is extra, and the user may not be able to see it. If you can't show anything, answer in text as usual.
