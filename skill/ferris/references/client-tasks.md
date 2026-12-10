# Client tasks

A client's task asks a client contact for something on the client portal: an answer, a decision, a file, a sign-off.
The client sees only what was sent to their portal, never the task itself. Read this before you remind a client, record
a client's answer, write what a task asks, or send it.

## Check where the ask stands first

A client task can look waiting on the client when the client was never asked. Before you remind the contact, record
their answer, or tell the user "it's waiting on the client", run:

```bash
ferris task T-<n> --requests --json
```

Read `portal_task_state`, then each round's `sent_at` and `responses`:

| What it shows | What it means | What to do |
|---|---|---|
| `portal_task_state` `not_shared` | The task isn't on the client's portal. The client only knows about it if someone told them on a call or by email | To ask through the portal: `ferris task T-<n> --client NAME` puts it there for review, then check its ask and `--send` it. A reminder makes no sense yet |
| `needs_review` or `ready_to_send`, round with no `sent_at` (text output: "not sent yet") | Drafted for the client, not sent. They haven't seen it | Read the ask back to the user, fix it if needed, and `--send` it on their word. Don't remind them about it |
| `sent`, the current round has `sent_at` and no `responses` ("waiting on the client") | Sent, no answer yet | A reminder fits, once a fair time has passed since `sent_at`. The Flow card's "nudge" @-mentions the contact on the task; the portal's own reminder email is sent from the app. Say when the ask was sent |
| `sent`, the current round has `responses` ("answered") | The client answered | Read the answers (files with `ferris download T-<n>`), act on them, and close the task when its done-when is met. A follow-up goes as a new round (`--ask`) |
| a sent round whose task is back in `needs_review` or `ready_to_send` ("taken back") | Someone unsent it | It waits on nobody. Ask the user whether to change it in the app and send it again, or cancel it |

When the client answered outside the portal (on a call, by email), record it on the task: a comment with what they
said and where, and the file they sent as an attachment (`ferris attach`). Don't send a portal ask for something they
already gave you. The Flow card's "they answered" button records the answer **and closes the task**: use it only when
the answer meets the task's done-when, and attach any file separately.

## Writing what it asks

One round is one ask: the text the contact reads at the top, and the questions they answer.

- **Address the contact by name** and say what is needed and why it matters to their project, in under 80 words, in
  plain text: "Priya, please practise invoice batching on the RIVER-01 practice project. It's how your monthly invoices
  will run from January."
- **Say what done looks like and how to reply:** "Reply here when it's done", "Upload the signed settings".
- **No internal names, task numbers, or dates the client didn't agree to.** A due date is a request until they agree.
- **Questions:** one `--question` per question, and only when you need a specific answer. A plain ask with no questions
  is fine for "do this and tell me". Forms:
  - `"What is your billing contact's email?"`: free text (types: text, textarea, select, multiselect, number, url,
    date, file).
  - `"Which window works? | Fri 10:00 | Mon 14:00"`: a choice.
  - `"file: Your signed settings document"`: asks for a file.
  Questions replace the whole list; `--questions JSON|@file` sets them all at once.
- **One ask per task.** Several things for the same contact at the same time can be one round with several questions.
  Things with different owners or different deadlines are separate tasks.
- **Show the user the text first** and write it on their word. Before it is sent, `--ask` and `--question` only save it.
  A sent round the client hasn't answered is changed in the app.

## Sending, follow-ups and taking back

- **Send** only on the user's word: `ferris task T-<n> --send --yes`. It goes live on the client's portal as the user,
  and the client is emailed. Read back `--requests` first and name the contact.
- **A follow-up** on a task the client answered goes to the client right away: `ferris task T-<n> --ask "<text>"
  [--question ...] --yes`. Same writing rules, and the user's word to send it.
- **Take a sent task back** with `ferris task T-<n> --unsend --yes`, on the user's word: it leaves the client's portal
  without telling them (they may have seen it already). Its ask and questions are then changed in the app, and `--send`
  sends it again. Use it for a task sent by mistake, or to merge several asks into one: the user moves the questions onto
  the task that stays (a sent round is changed in the app), then unsend and cancel the extra ones.

## Commands

| The user wants | Run |
|---|---|
| where an ask stands, and what the client answered | `ferris task T-<n> --requests` (`--json` for the states above) |
| ask the client for something new | `ferris task new "<title>" --client NAME [--due DATE] --ask "<text>" [--question ...]`. It isn't sent yet: tell the user so |
| put an existing task on the client's portal | `ferris task T-<n> --client NAME` (it waits for review until sent) |
| write or fix what it asks (before it is sent) | `ferris task T-<n> --ask "<text>" [--question ...]` |
| send it | `ferris task T-<n> --send --yes`, on the user's word |
| a follow-up after the client answered | `ferris task T-<n> --ask "<text>" [--question ...] --yes` |
| take a sent task back | `ferris task T-<n> --unsend --yes`, on the user's word |
| the files the client sent | `ferris download T-<n>` |
