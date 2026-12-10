# Ferris's agents

The user isn't the only one working the project. `ferris people` lists Ferris's agents next to the team and client
contacts:

- **The project manager** (one per project) keeps the project's state, working for the project's lead:
  - It reads every document that reaches the project (uploads, synced email and meetings, update notes) and moves
    what each one touches: the plan items' status, dates and progress notes, and the tasks.
  - It writes an agreed value (a milestone's date, a requirement) only when the document shows both sides agreed.
    Otherwise it holds the change and asks the lead on a question card in their Flow.
  - It creates the tasks a document calls for. Work someone took on is committed; the rest it plans as its forecast
    (planned tasks), which it keeps up to date and never works itself.
  - On a member's task it comments with what a document says, and leaves the moving to that member (or their
    assistant).
  - When it sees work finished but a person was involved, it asks for a close on a Flow card instead of closing it.
  - It also makes a scheduled pass over the whole project, and handles what the client asks on the portal.
- **A member's assistant**, for members who have one, works the tasks that member is Responsible for: it prepares
  drafts as attachments, comments on progress, and puts finished work up for their review on a Flow card.

Work with them, not around them:

- **They hear the project through documents and comments.** Something that spans several items or carries a source
  (a meeting, a client email, a decision) is a document: see [Keep Ferris informed](../SKILL.md#keep-ferris-informed). Something
  about one task is a comment on it.
- **Don't redo their work.** After an upload, give Ferris time, then read what it did (`ferris changes --since <today>`,
  `ferris tasks`) before creating tasks or changing the plan yourself; a task the document already produced is not
  created twice.
- **Their changes are the project's record too.** `ferris changes` and `--history` name the agent that made each
  change. When the user disagrees with one, change it on their word, within the rules in SKILL.md's "What the user
  tells you goes on the item" (an agreed date or requirement only when the user says both sides agreed). Say why where the project
  manager reads it: a comment on the task, or for a plan item, an update note.
- **Their cards are the user's decisions.** A Flow card an agent raised (a close, a question, a draft to approve)
  waits on the user: present it as [flow.md](flow.md) says.
