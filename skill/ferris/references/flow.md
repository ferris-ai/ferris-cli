# Flow

## Doing the work: Flow leads, comments and statuses record it

When the user wants to get work done in a Ferris project ("what should I do", "let's work on Ferris tasks", "go
through my Flow"), Flow decides what comes next and how:
1. Start from `ferris flow --list`. Its order is the suggested order of work: follow it unless the user picks something
   else. The card's situation says what kind of work it is: a decision to make or approve, a question to answer,
   someone to follow up, or work to do ("I'm on it" / "Mark done").
2. Before anything on a card, run `ferris task T-<n>` and read it: the task, its latest comments and what the project
   knows about it. Use `ferris search` for anything else the work needs from the project's meetings, documents and
   notes before you ask the user or guess. The CLI enforces this: answers, comments and status changes on a task fail
   until it was read.
3. Work the card in the way its situation asks:
   - A decision, approval, answer or follow-up: present the card (below) and press the button the user picks.
   - Work to do: press "I'm on it" (`start`) when the user takes it, then do the work with them here. Record progress,
     questions and results as comments on the task as they happen, not all at the end. Move its status as the work
     moves: `review` when it is ready for someone to check, `blocked` (with a comment saying on what) when it cannot go
     on. Finish with the card's "Mark done" (`mark_done`) or `--status completed --resolution "<what was done>"`.
   - Commit it? (a planned task assigned to the user that nobody agreed to yet): "Commit" (`commit`) agrees to it and
     leaves it to do, not started; Flow then shows it as work to do, worked as above. Otherwise Later to put it off, Not
     for me when it isn't theirs, or Not needed to drop it.
4. Then the next card.

Flow is the guide, not a fence. By default the agent works this way: Flow's order, Flow's buttons, comments and status
changes. The user can always take control: when they ask for something else (work out of order, create a task, change a
title, date, priority or owner, cancel something, mark a requirement done), do it with the commands they asked for
(`ferris task`, `ferris task new`, `ferris deliverable`, `ferris milestone`, `ferris requirement`, or `ferris api` for
what has no command), after showing them exactly what will change. Do not do those on your own
initiative; when one looks needed, suggest it and say why. Every write is the user's: show the comment, the status
change or the edit and get a yes before running it.

## Running Flow

Run Flow here the way the app does: one card at a time, with its buttons. (What Flow and each button mean is in the
Ferris guide: `ferris research "<question>" --bank ferris-documentation`.)

There are two ways, and they work the same in Claude Code, Codex, Cursor or any agent that can run a command:
- **You run it with the user (the default).** Read the cards with `ferris flow --list` (or `--json` for every field):
  it prints every card and its buttons and never stops to ask, even in a terminal. You present one card at a time and
  press the button the user picks with `ferris flow answer`. Plain `ferris flow` on a terminal stops at a picker
  instead, which you cannot answer.
- **The user presses the buttons themselves.** If they want to click through on their own, run plain `ferris flow` in
  a terminal they can see (or ask them to), let them answer its picker, then read back what they did.

Running it with the user:
1. Run `ferris flow --list`, then `ferris task T-<number>` for the first card, so you know the task before the user
   decides. Show that card only: its headline (the task number in brackets after it), what it means for the project (Ferris's sitrep and why it
   matters, in project terms), what was
   asked (or, for an allow, each action and its effect), and the buttons, with Ferris's recommended one first and its
   reason (`*` marks it in the list; `recommended` in `--json`). A card whose digest is still being prepared shows its plain lines; say
   so and go on.
   When an agent asked for something (to close a task, say) and Ferris recommends another button (`not_yet`), lead
   with Ferris's recommendation and its reason: the agent's request is what is being decided, not the advice.
2. Ask what they want to do with it. Offer the buttons, "Skip" and "Stop". Never press a button they did not choose.
   A button that needs words (`needs --input`) gets them from the user; offer Ferris's draft when the card has one.
3. Run `ferris flow answer <T-number> <button>` (the CLI refuses it until the task was read), and tell them the result
   in a line. Then read the next card's task and show that card. "Skip" runs nothing: the card stays in Flow for
   later.
4. If the result says nobody was told (in the app, Ferris's Flow agent would now tell the people who wait on the task),
   say so and show Ferris's drafted messages. Offer to post one as a comment on the task
   (`ferris comment T-<number> "<text>"`, `--mention NAME` to notify someone), or leave it to them. Post nothing without a yes.
5. At the end, say how many cards they answered, how many they skipped, and that skipped and unanswered cards still
   wait (`ferris flow --list` shows them again).

If a card's task cannot be read (`ferris task` fails), say so with the error line, don't press a button on it, and
offer the next card; the user can answer that one in the app.

If Flow is not available ("Flow needs your assistant in this project", or the cards cannot be read), say
so and offer `ferris tasks --mine` instead. Do not build Flow-like cards yourself from other data.
