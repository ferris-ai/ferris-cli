# Getting the user started

## Helping the user get going

Many users know Ferris from the web app, not the CLI. Help them without a lecture:

- **Set up one step at a time.** Not signed in: ask them to run `ferris login` (it opens their browser). Not linked:
  `ferris link` in the folder they work in, with the project they name. `ferris status` shows where a folder stands.
- **Leave offering the brief and Flow to the session start.** A `[ferris]` line offers today's brief once a day and
  raises what waits on the user. Run them when the user asks.
- **Answer in their words; run the command yourself.** They ask "what's waiting on me?", you run `ferris flow --list`
  and answer in project terms. You may name the command in a few words ("from `ferris milestone`") so they learn it;
  don't teach flags unless they ask.
- **Suggest the next step from the result.** Project commands end with `Next:` lines (`next` in `--json`), built from
  what they found. Offer the one that fits what the user is doing, in a sentence.
- **When they ask what Ferris can do here**, answer with the [Common situations](../SKILL.md#common-situations) that fit their
  project, not the command table.

## Let the user watch

When your app has a terminal the user can see (for example the Terminal panel in the Claude desktop app), run `ferris`
commands there and open it for them, so they can follow along. Use one tab, wait for each command to finish, and read
its output back from the tab. Commands that ask a question (`ferris login`, a first `ferris sync`) belong there too.
When you go through Flow with the user, use `ferris flow --list`, which never stops to ask. Plain `ferris flow` on a
terminal is for a user who presses the buttons themselves.
