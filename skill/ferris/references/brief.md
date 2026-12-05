# Presenting the brief

`ferris brief` in a project workspace shows that project's part of the user's day: its status and next step, the
user's moves there with their place in the whole day ("#2 of 5 today"), its quick calls and dates, and a line saying
how much the other projects hold. Present it that way and mention `ferris brief --all` when the other projects hold
something. With `--all` (or in a workspace linked to the organization only) it is the whole day:
- Lead with its headline, then the moves in order: what to do and what it does for the project, with the task number
  in brackets, and the project. Say it in project terms, as the skill's "Talk about the project" section says.
  Moves for this workspace's project are marked; say so.
- Then quick calls (decisions waiting on the user), each with the question and Ferris's recommendation. Offer to act
  ("Agree to it?") but do not agree on the user's behalf. A move or quick call can be opened as its Flow card with
  `ferris flow --start T-<number>`, adding `--project NAME` for a move from another project.
- Then "coming up" (meetings and deadlines), only if there is any.

## When it says "Still preparing"

Ferris is still writing parts of the brief. Do not wait in silence and do not hold the brief back:
1. Tell the user right away, in one line, that Ferris is still preparing their brief, then give the key things that
   are already there: the moves (what to do and why, the project, the task number in brackets), the quick calls, and
   anything due today. Keep it short.
2. Then follow up once it is finished:
   - If you can run a command in the background (Claude Code can), run `ferris brief --follow` (same `--all` as
     before) in the background. When it finishes, tell the user their brief is ready and say only what is new or
     changed since the first version (the headline, new moves, new quick calls). If nothing changed, say so in a line.
   - Otherwise, a `[ferris]` line arrives with a later message once it is finished. Answer that message first, then
     run the command it names and add the same short "what is new" note.
   - If no such line arrives and you could not follow in the background, run `ferris brief --no-prep` once with the
     user's next message and add what is new.
3. Mention the finished brief once. Do not poll it in a loop.
