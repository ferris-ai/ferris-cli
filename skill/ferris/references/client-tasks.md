# Writing what a client's task asks

Read this before `--ask` / `--question` on a client's task (`ferris task new ... --client NAME` or `ferris task T-<n>`).

- The ask addresses the contact by name and says what is needed and why, in under 80 words, in plain text.
- No internal names, task numbers or dates the client didn't agree to.
- One `--question` per question. `"Which window works? | Fri 10:00 | Mon 14:00"` is a choice; `"file: Your invoice
  sample"` asks for a file. Questions replace the whole list (`--questions JSON|@file` sets them all at once).
- Show the user the text first and write it on their word. A sent round the client hasn't answered is changed in the
  app.
- A follow-up on a task the client answered goes to the client right away: same rules, and the user's word to send it.
- A sent task can be taken back with `ferris task T-<n> --unsend --yes`, on the user's word: it leaves the client's
  portal without telling them; its ask and questions are then changed in the app, and `--send` sends it again. Use it
  for a task sent by mistake, or to merge several asks into one: the user moves the questions onto the task that stays
  in the app first (a sent round is changed there), then unsend and cancel the extra ones.
