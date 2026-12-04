# Writing what a client's task asks

Read this before `--ask` / `--question` on a client's task (`ferris task new ... --client NAME` or `ferris task T-<n>`).

- The ask addresses the contact by name and says what is needed and why, in under 80 words, in plain text.
- No internal names, task numbers or dates the client didn't agree to.
- One `--question` per question. `"Which window works? | Fri 10:00 | Mon 14:00"` is a choice; `"file: Your invoice
  sample"` asks for a file. Questions replace the whole list (`--questions JSON|@file` sets them all at once).
- Show the user the text first and write it on their word. A sent round the client hasn't answered is changed in the
  app.
- A follow-up on a task the client answered goes to the client right away: same rules, and the user's word to send it.
