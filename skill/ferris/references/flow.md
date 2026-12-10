# Flow

Flow is the user's queue in a Ferris project: the tasks waiting on them and ready now, one card at a time, most worth
doing first, each with Ferris's summary and its buttons. What Flow and each button mean is in the Ferris guide:
`ferris research "<question>" --bank ferris-documentation`.

## Two ways to run it

- **You run it with the user (the default).** `ferris flow --list` prints every card and its buttons and never stops to
  ask, even in a terminal (`--json` for every field). You show one card at a time and press the button the user picks
  with `ferris flow answer`.
- **The user presses the buttons themselves.** Plain `ferris flow` in a terminal they can see stops at a picker for
  each card. Run it there (or ask them to), let them answer, then read back what they did. Don't run plain
  `ferris flow` yourself: you can't answer its picker.

## Running it with the user

1. **Read the first card's task before showing it.** Run `ferris flow --list`, then `ferris task T-<n>` for the first
   card, so you know the task before the user decides. Its order is the suggested order of work: follow it unless the
   user picks something else.
2. **Show that one card** as the skill's "Explaining a task" says: what it is and why it matters to the project (the
   card's "Why it matters" line is Ferris's own reason; say it as what it moves), where it stands, and what the card
   asks (for a card asking to allow actions, each action and its effect). Then its buttons, Ferris's recommended one
   first with its reason (`*` in the list, `recommended` in `--json`). A card still being prepared shows only its plain
   lines: say so and go on.
   When an agent asked for something (to close a task, say) and Ferris recommends another button (`not_yet`), lead
   with Ferris's recommendation and its reason: the agent's request is what is being decided.
   When you disagree with Ferris's recommendation, still give it first with its reason, then say what you would pick
   and why, as your view. The user decides.
3. **Ask what they want to do.** Offer its buttons, "Skip" and "Stop". Never press a button they didn't choose. A
   button that needs words (`needs --input`) gets them from the user; offer Ferris's draft when the card has one.
4. **Press it:** `ferris flow answer T-<n> <button>` (with `--input TEXT`, `--person NAME`, or `--reason KEY` for
   `not_needed`), and tell them the result in a line. "Skip" runs nothing: the card stays for later.
5. **When the result says nobody was told** (in the app, Ferris would tell the people who wait on the task), say so and
   show Ferris's drafted messages. Offer to post one as a comment (`ferris comment T-<n> "<text>"`, `--mention NAME` to
   notify someone), or leave it to them. Post nothing without a yes.
6. **Then the next card:** read its task, show it.
7. **At the end**, say how many cards they answered and skipped, and that skipped and unanswered cards still wait
   (`ferris flow --list` shows them again).

## What each kind of card asks

The card's situation says what kind of work it is:

- **A decision to make or approve, or a question to answer:** show the card as above and press the button the user
  picks.
- **A follow-up on a client** ("nudge", "they answered"; Ferris raises these when a client contact is Responsible):
  first check where the ask stands with `ferris task T-<n> --requests` ([client-tasks.md](client-tasks.md)). "Nudge"
  @-mentions the contact on the task with your note, and only fits an ask the client was sent and hasn't answered; when
  it was never sent, say so: the next step is sending it, not a reminder. "They answered" records their answer and
  closes the task, so use it only when the answer meets the done-when.
- **Work to do** ("I'm on it" / "Mark done"): press "I'm on it" (`start`) when the user takes it on, then work it to
  done with them as the skill's "Working a task to done" section says. Finish with
  `ferris task T-<n> --status completed --resolution "<what shows it is done>"`, which records the evidence. "Mark
  done" (`mark_done`) closes it with no resolution: if the user presses it, put the evidence in a comment.
- **Commit it?** (a planned task meant for the user that nobody agreed to yet): "Commit" (`commit`) agrees to it and
  leaves it to do, not started; it then comes back as work to do. Otherwise "Later" puts it off, "Not for me" when it
  isn't theirs, "Not needed" drops it.

## Outside the order

Flow is the guide, not a fence. When the user asks for something else (work out of order, create a task, change a
title, date, priority or owner, cancel something, mark a requirement done), do it with the commands they asked for,
after showing exactly what will change. Don't do those on your own; when one looks needed, suggest it and say why.

## When it fails

- A card's task can't be read (`ferris task` fails): show the error line, don't press a button on it, and offer the
  next card. The user can answer that one in the app.
- Flow isn't available ("Flow needs your assistant in this project", or the cards can't be read): say so and offer
  `ferris tasks --mine` instead. Don't build Flow-like cards yourself from other data.
