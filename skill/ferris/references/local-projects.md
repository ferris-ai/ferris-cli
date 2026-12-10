# Local projects and Ferris

`project-state` is the free, local skill: it tracks a project from a folder of documents on this computer, with no
Ferris account (`ferris new project-state NAME --folder DIR` sets one up). Which one holds the project's state depends
on the workspace:

- **Signed out, not linked, or linked without sending documents:** the local project holds it. Use the
  `project-state` skill for its facts and updates; this skill only offers `ferris sync` when new documents wait.
- **Linked and sending documents on its own** (`ferris link --sync on`): Ferris holds it. Files in the local project's
  source folder go to the Ferris project, the session start stops raising local reminders and local-vs-Ferris
  differences, and you do not process documents into the local project. Use `ferris plan`, `ferris search` and
  `ferris research` for what the project knows.

Only files in a local project's source folder (the folder given to `ferris new project-state`) are synced; anything
else goes up with `ferris upload`.

When a session-start line says local state and Ferris disagree on a deliverable, show both sides: the local status with
its date (and, from the project-state report, the quote behind it) and the Ferris deliverable's status. Ask which is
right. If Ferris is right, the local fix is a correction note through the `project-state` skill. If the local state is
right, offer `ferris deliverable NAME --status S`. Change neither side without a yes.
