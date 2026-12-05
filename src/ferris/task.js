// ferris task / ferris comment / ferris people: one task in the linked project, as the user or their agent works on
// it: read it, create one, change its status, title, priority, due date, deliverable or owner, cancel it with a
// reason, and comment on it. Every change but a new task needs the task read first.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { closePrompts, confirm, info, interactive, line, ok, ui } from "../ui.js";
import { listOf, rest } from "./client.js";
import { match, needSignIn } from "./commands.js";
import { printKnowledge, readTaskContext, requireContext, searchKnowledge, markContextRead } from "./knowledge.js";
import { forgetNextSteps, myActor, orgProjects, readCache, readLink, writeCache } from "./workspace.js";
import { printAttachments, taskAttachments } from "./download.js";
import { numberedDeliverables, pickItem, planList } from "./plan.js";
import { printBlockers, printTaskHistory, sinceArg } from "./history.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { fmtDate, isDay, plainMarkdown, TASK_STATUSES as STATUSES, withNames, wrap } from "./format.js";
import fs from "node:fs";
import path from "node:path";

export const TASK_HELP = `ferris task <T-123> [--project NAME] [--json]
  One task: its title, status, priority, dates, description, attachments, latest comments, and what the project knows about it
  (meetings, documents and notes). Reading it is what lets the commands below change it, for the next two hours.
ferris task <T-123> [--status S] [--title T] [--description D] [--priority P] [--due DATE|none]
             [--deliverable NAME|N|none] [--owner NAME|me]
  Change it, as you. --status in_progress|review|blocked|completed|pending|backlog|cancelled: completed needs
  --resolution (what was done), cancelled needs --reason (why it is not needed). --owner makes that person the one
  Responsible in place of the current one (anyone else on the task keeps their role).
ferris people [--project NAME] [--json]
  The people on the project (team, client contacts, Ferris's agents): the names --owner and --mention take.
ferris people add <NAME|EMAIL>   put a member of your organization on the project
ferris invite <EMAIL> [--role member|admin|viewer]   invite someone to your organization
ferris contact add <NAME> [--email E] [--title T]   put a client contact on the project
ferris task new <title> [--description D] [--priority P] [--due DATE] [--deliverable NAME] [--owner NAME|me]
  Create a task in the project, as you.
ferris task new <title> --client NAME [--due DATE] ...   a task for a client contact on the client portal
ferris task <T-123> --client NAME      make a client contact the one Responsible and put the task on their portal
  Either way the task waits for review until it is sent: with --send, or by a person from the task in the app.
ferris task <T-123> --requests         what the task asks the client, round by round, and their answers
ferris task <T-123> [--ask TEXT] [--question Q]... [--questions JSON|@FILE|none]
  Write what a client's task asks (also with task new --client). --ask is the text the client reads at the top; each
  --question is one they answer: "Which window works? | Fri 10:00 | Mon 14:00" is a choice, "file: Your hourly
  invoice sample" asks for a file (types: text, textarea, select, multiselect, number, url, date, file). Questions
  replace the whole list. Before it is sent this only saves it. On a task the client has answered it asks a
  follow-up: the next round goes to the client right away, as "Ask a follow-up" does in the app.
ferris task <T-123> --send [--yes]     send a client's task to the client, as you: it goes live on their portal (also
  with task new --client and --ask). Anything that reaches the client asks first; --yes skips that.
ferris task <T-123> --unsend [--yes]   take a sent task back off the client's portal, as you: it stops waiting on
  them, and they are not told (they may have seen it already). --send sends it again; --status cancelled --reason "..." closes it.
ferris task <T-123> --commit           commit a task Ferris planned, as you: it becomes committed work
ferris task <T-123> --blockers         what the task waits on and what waits on it
ferris task <T-123> --history [--since DATE|monday|7d]   its changes, newest first, with who made them
ferris attach <T-123> <FILE> [--label TEXT]   attach a file to the task, as you (up to 50 MB)
ferris comment <T-123> [--mention NAME]... [--project NAME] [--] <text>
  Comment on the task, as you. --mention notifies that person.
ferris search <query> [--task T-123] [--limit N] [--project NAME] [--json]
  Search what the project knows. --task counts as reading that task's context.
Text that starts with "-" (a markdown list) goes after --: ferris comment T-12 -- "- exported the file". An option
value that starts with "-" takes =: --resolution="- did x".`;

const PRIORITIES = ["critical", "high", "medium", "low"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function projectFor(api, flag) {
  const link = readLink();
  if (flag) {
    const p = match(await orgProjects(api, link?.organization_id), flag);
    if (!p) throw new CliError(`no project matches "${flag}"`);
    return { id: p.id, name: p.name };
  }
  if (link?.project_id) return { id: link.project_id, name: link.project_name };
  throw new CliError("link this workspace to a project first (ferris link), or pass --project");
}


/** The id of task number n in this project from what this workspace has already read (ids never change), or null. */
export function knownTaskId(projectId, n) {
  const tasks = readCache("tasks");
  if (tasks?.project_id === projectId && tasks.tasks?.[n]?.id) return tasks.tasks[n].id;
  const seen = readCache("task_ids");
  return seen?.project_id === projectId ? seen.ids?.[n] ?? null : null;
}

function rememberTaskId(projectId, n, id) {
  const seen = readCache("task_ids");
  const ids = seen?.project_id === projectId ? seen.ids ?? {} : {};
  ids[n] = id;
  writeCache("task_ids", { project_id: projectId, ids: Object.fromEntries(Object.entries(ids).slice(-500)) });
}

/** T-123, 123 or a task id → the task's id. A number this workspace has seen needs no request; otherwise the task lists are read. */
export async function taskId(api, project, ref) {
  if (!ref) throw new CliError("which task? Pass its number, like T-123");
  if (UUID.test(ref)) return ref;
  const n = Number(String(ref).replace(/^t-?/i, ""));
  if (!Number.isInteger(n)) throw new CliError(`"${ref}" is not a task number`);
  const known = knownTaskId(project.id, n);
  if (known) return known;
  const scan = async (kind) => {
    for (let offset = 0; offset < 5000; offset += 200) {
      const tasks = listOf(await rest(api, `/projects/${project.id}/tasks`, { query: { kind, status: STATUSES, limit: 200, offset } }), "tasks");
      const hit = tasks.find((t) => t.task_number === n);
      if (hit) return hit.id;
      if (tasks.length < 200) return null;
    }
    return null;
  };
  // most numbers are board work; a T-number can also be an issue or a people approval, read together after that
  let id = await scan("general");
  if (!id) {
    const others = await Promise.allSettled([scan("issue"), scan("administrative")]);
    id = others.find((r) => r.status === "fulfilled" && r.value)?.value ?? null;
    const failed = others.find((r) => r.status === "rejected");
    if (!id && failed) throw failed.reason;
  }
  if (!id) throw new CliError(`T-${n} is not a task in ${project.name}`);
  rememberTaskId(project.id, n, id);
  return id;
}

const one = (body) => body?.task ?? body;

/** Every comment on a task, oldest first: the list comes in pages, so the latest ones are on the last page. */
async function allComments(api, base) {
  const all = [];
  for (let offset = 0; offset < 2000; offset += 200) {
    const page = listOf(await rest(api, `${base}/comments`, { query: { limit: 200, offset } }), "comments");
    all.push(...page);
    if (page.length < 200) break;
  }
  return { comments: all };
}
const refOf = (ref) => (UUID.test(ref) ? ref : `T-${String(ref).replace(/^t-?/i, "")}`);

function printTask(t, comments, knowledge, attachments, names = new Map()) {
  line("");
  line(`  ${ui.accent(`T-${t.task_number ?? "?"}`)} ${ui.bold(t.title ?? "")}`);
  const facts = [t.status?.replace("_", " "), t.priority, t.due_date ? `due ${fmtDate(t.due_date)}` : null, t.deliverable_title ? `deliverable ${t.deliverable_title}` : null].filter(Boolean);
  if (facts.length) line(`  ${ui.dim(facts.join(" · "))}`);
  if (t.description) {
    line("");
    line(wrap(plainMarkdown(withNames(String(t.description).split("\n").slice(0, 30).join("\n"), names), ui.bold), 2));
  }
  if (attachments.length) {
    line("");
    line(`  ${ui.bold("Attachments")}`);
    printAttachments(attachments, `T-${t.task_number ?? "?"}`);
  }
  if (comments.length) {
    line("");
    line(`  ${ui.bold("Latest comments")}`);
    for (const c of comments.slice(-5)) {
      const who = c.author_name ?? c.author?.display_name ?? c.actor_name ?? names.get(c.author_actor_id) ?? "";
      line(`    ${ui.dim([who, fmtDate(c.created_at)].filter(Boolean).join(" · "))}`);
      line(wrap(plainMarkdown(withNames(c.body, names), ui.bold), 4));
    }
  }
  line("");
  if (knowledge.failed) line(`  ${ui.dim(`What the project knows: search failed (${knowledge.failed})`)}`);
  else printKnowledge(knowledge.results);
  line("");
}

/** The task this workspace is working on: set when it goes in progress here, cleared when it leaves that state. The
 * hooks put its news first and keep it across compaction. */
export function setCurrent(projectId, task, status) {
  const cur = readCache("current");
  if (status === "in_progress") writeCache("current", { project_id: projectId, task_id: task.id, task_number: task.task_number ?? null, title: task.title ?? null, since: new Date().toISOString() });
  else if (cur?.task_id === task.id) writeCache("current", {});
}

const TASK_OPTIONS = {
  status: { type: "string" }, resolution: { type: "string" }, reason: { type: "string" }, title: { type: "string" },
  description: { type: "string" }, priority: { type: "string" }, due: { type: "string" }, deliverable: { type: "string" },
  owner: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" },
  commit: { type: "boolean" }, blockers: { type: "boolean" }, history: { type: "boolean" }, since: { type: "string" },
  client: { type: "string" }, requests: { type: "boolean" }, send: { type: "boolean" }, unsend: { type: "boolean" }, yes: { type: "boolean", short: "y" },
  ask: { type: "string" }, question: { type: "string", multiple: true }, questions: { type: "string" },
  help: { type: "boolean", short: "h" },
};

const EDIT_FLAGS = ["status", "title", "description", "priority", "due", "deliverable", "owner", "client"];

// a client's task is staged for review; a person sends it, from the app or with --send
const STAGED = "needs_review";

function dateArg(v) {
  if (v === undefined) return undefined;
  if (/^(none|clear|-)$/i.test(v)) return null; // clears it
  if (!isDay(v)) throw new CliError("--due must be a date like 2026-12-15, or none");
  return v;
}

/** A person on the project by name, id or "me" → their actor id. Agents are left out unless named exactly. */
async function actorFor(api, project, q) {
  const actors = listOf(await rest(api, `/projects/${project.id}/actors`), "actors");
  if (/^me$/i.test(q)) {
    const cred = needSignIn(api).cred;
    const me = await myActor(api, project.id, cred.user_id);
    if (!me) throw new CliError(`could not tell which person in ${project.name} you are; pass your name`);
    return me;
  }
  const people = actors.filter((a) => a.actor_type !== "agent");
  const a = actors.find((x) => x.actor_id === q) ?? match(people, q, (x) => x.display_name ?? "") ?? actors.find((x) => (x.display_name ?? "").toLowerCase() === String(q).toLowerCase());
  if (!a) throw new CliError(`no one in ${project.name} matches "${q}" (ferris people lists them)`);
  return a.actor_id;
}

const QUESTION_TYPES = ["text", "textarea", "select", "multiselect", "number", "url", "date", "file"];
const CHOICES = ["select", "multiselect"];

/** One --question: "label", "type: label", or "label | option | option" (a choice). Asked questions are required. */
export function parseQuestion(spec) {
  let text = String(spec).trim();
  let type;
  const m = text.match(/^(\w+):\s*([\s\S]+)$/);
  if (m && QUESTION_TYPES.includes(m[1].toLowerCase())) [type, text] = [m[1].toLowerCase(), m[2]];
  const [label, ...options] = text.split("|").map((x) => x.trim());
  if (!label) throw new CliError(`--question "${spec}" has no question`);
  const opts = options.filter(Boolean);
  if (opts.length) {
    type ??= "select";
    if (!CHOICES.includes(type)) throw new CliError(`--question "${label}": options go with select or multiselect`);
    if (opts.length < 2) throw new CliError(`--question "${label}": a choice needs at least two options`);
  } else if (CHOICES.includes(type)) throw new CliError(`--question "${label}": a choice needs options, like "${label} | Yes | No"`);
  return { label, type: type ?? "text", required: true, ...(opts.length ? { options: opts } : {}) };
}

/** The request body from --ask, --question and --questions, or null when none was given. */
function requestBody(values) {
  const body = {};
  if (values.ask !== undefined) body.ask = values.ask.trim() || null;
  if (values.question?.length && values.questions !== undefined) throw new CliError("--question or --questions, not both");
  if (values.question?.length) body.questions = values.question.map(parseQuestion);
  if (values.questions !== undefined) {
    if (/^none$/i.test(values.questions)) body.questions = [];
    else {
      const raw = values.questions.startsWith("@") ? fs.readFileSync(path.resolve(values.questions.slice(1)), "utf8") : values.questions;
      let list;
      try {
        list = JSON.parse(raw);
      } catch {
        throw new CliError("--questions takes a JSON list, @file.json or none");
      }
      if (!Array.isArray(list)) throw new CliError("--questions takes a JSON list of {label, type, required, options}");
      body.questions = list;
    }
  }
  return Object.keys(body).length ? body : null;
}

const writeRequest = (api, project, id, body) => rest(api, `/projects/${project.id}/tasks/${id}/request`, { method: "PUT", body });
const sendRequest = (api, project, id) =>
  rest(api, `/projects/${project.id}/tasks/${id}/request/send`, { method: "POST" }).then((r) => (forgetNextSteps(), r));
const unsendRequest = (api, project, id) =>
  rest(api, `/projects/${project.id}/tasks/${id}/request/unsend`, { method: "POST" }).then((r) => (forgetNextSteps(), r));

/** The client contact a task is with, by name, for "Send T-5 to Priya Shah?". */
async function clientOf(api, project, task) {
  const id = (task?.assignees ?? []).find((a) => a.raci_role === "responsible")?.actor_id;
  const actors = listOf(await rest(api, `/projects/${project.id}/actors`).catch(() => ({})), "actors");
  return actors.find((a) => a.actor_id === id)?.display_name ?? "the client";
}

/** Anything that reaches the client asks first; --yes skips it, and off a terminal --yes is needed. */
async function confirmSend(question, values, why = "this reaches the client") {
  if (values.yes) return true;
  if (!interactive) throw new CliError(`${question.replace(/\?$/, "")}: ${why}, so add --yes to go ahead`);
  const go = await confirm(question, { yes: false });
  closePrompts();
  return go;
}

/** A client contact on the project by name or id → { actor_id, display_name }. */
async function contactFor(api, project, q) {
  const contacts = listOf(await rest(api, `/projects/${project.id}/actors`), "actors").filter((a) => a.actor_type === "contact");
  const a = contacts.find((x) => x.actor_id === q) ?? match(contacts, q, (x) => x.display_name ?? "");
  if (!a) throw new CliError(`no client contact in ${project.name} matches "${q}" (ferris people lists them; ferris contact add puts one on the project)`);
  return { actor_id: a.actor_id, display_name: a.display_name ?? q };
}

/** Where a client's task stands with the client, and its current round: the requests read says, the task read doesn't. */
async function clientRound(api, base) {
  const r = (await rest(api, `${base}/requests`)) ?? {};
  const rounds = Array.isArray(r.rounds) ? r.rounds : [];
  const current = rounds.find((x) => x.round === r.current_round) ?? rounds.at(-1) ?? null;
  const state = r.portal_task_state ?? null;
  return { r, rounds, current, state, sent: state === "sent", answered: Boolean(current?.responses?.length) };
}

const CLOSED = ["completed", "cancelled"];
const SENDABLE = ["needs_review", "ready_to_send"];

/** Does the request, after this write, ask the client anything? */
const asksSomething = (request, current) => Boolean((request && "ask" in request ? request.ask : current?.ask) || (request && "questions" in request ? request.questions : current?.questions)?.length);

/** What --send needs before it asks: an open, agreed task that asks the client something and isn't with them yet.
 * `status` is the one the task will have after this command's edit. */
function sendable(task, cr, ref, { request, status = task?.status, staging = false } = {}) {
  if (cr.sent && request) throw new CliError(`${ref} is already with the client: --ask or --question alone asks a follow-up, so drop --send`);
  if (cr.sent) throw new CliError(`${ref} is already with the client. Once they answer, ask a follow-up: ferris task ${ref} --ask "..."; to take it back: ferris task ${ref} --unsend`);
  if (!staging && !SENDABLE.includes(cr.state)) throw new CliError(`${ref} isn't waiting to go to the client: give it to a contact with --client first`);
  if (CLOSED.includes(status)) throw new CliError(`${ref} is ${status}: reopen it before it goes to the client`);
  if (task?.commitment && task.commitment !== "committed") throw new CliError(`${ref} is planned, not agreed yet: ferris task ${ref} --commit first`);
  if (!asksSomething(request, cr.current)) throw new CliError(`${ref} asks the client nothing yet: add --ask or --question`);
}

/** A declined confirm: nothing was sent. */
function declined(values, text, result = { sent: false }) {
  if (values.json) return printJson({ ...result, declined: true }, []);
  line(`  ${text}`);
  return 0;
}

/** The body fields shared by task create and edit, from the flags. */
async function taskFields(api, project, values) {
  const body = {};
  if (values.title !== undefined) {
    if (!values.title.trim()) throw new CliError("the title is empty");
    body.title = values.title.trim();
  }
  if (values.description !== undefined) body.description = values.description;
  if (values.priority !== undefined) {
    const pr = values.priority.toLowerCase();
    if (!PRIORITIES.includes(pr)) throw new CliError(`priority must be one of: ${PRIORITIES.join(", ")}`);
    body.priority = pr;
  }
  const due = dateArg(values.due);
  if (due !== undefined) body.due_date = due;
  if (values.deliverable !== undefined) {
    if (/^(none|clear|-)$/i.test(values.deliverable)) {
      body.deliverable_id = null;
      return body;
    }
    const { items } = await numberedDeliverables(api, project.id);
    body.deliverable_id = pickItem(items, values.deliverable, "deliverable").id;
  }
  return body;
}

async function createTask(api, project, title, values) {
  if (values.status || values.resolution || values.reason) throw new CliError("a new task starts open; change its status after creating it");
  if (values.owner && values.client) throw new CliError("--owner or --client: a client's task has the client as its one Responsible");
  const request = requestBody(values);
  if (request && !values.client) throw new CliError("--ask and --question go with --client: only a client's task asks them something");
  const body = { ...(await taskFields(api, project, { ...values, title })) };
  if (values.owner) body.assignees = [{ actor_id: await actorFor(api, project, values.owner), raci_role: "responsible" }];
  if (values.send && !values.client) throw new CliError("--send goes with --client: only a client's task goes to the client");
  if (values.send && !asksSomething(request, null)) throw new CliError("--send needs --ask or --question: what the client is asked");
  let who = null;
  if (values.client) {
    const contact = await contactFor(api, project, values.client);
    who = contact.display_name;
    body.assignees = [{ actor_id: contact.actor_id, raci_role: "responsible" }];
    body.portal_task_state = STAGED;
  }
  if (values.send && !(await confirmSend(`Create "${body.title}" and send it to ${who}? It goes live on their portal`, values))) return declined(values, "Not created.");
  const t = one(await rest(api, `/projects/${project.id}/tasks`, { method: "POST", body }));
  forgetNextSteps();
  if (t?.id) markContextRead(project.id, t.id); // you wrote it: no need to read it before the next change
  const ref = `T-${t?.task_number ?? "?"}`;
  let saved = null;
  if (request && t?.id) {
    try {
      saved = await writeRequest(api, project, t.id, request);
    } catch (e) {
      throw new CliError(`created ${ref}, but its request was not saved: ${e.message}. Try again with ferris task ${ref} --ask ...`);
    }
  }
  let sent = null;
  if (values.send && t?.id) {
    try {
      sent = await sendRequest(api, project, t.id);
    } catch (e) {
      throw new CliError(`created ${ref}${saved ? " with its request" : ""}, but it was not sent: ${e.message}. Send it with ferris task ${ref} --send`);
    }
  }
  const next = [
    step(cmd("task", ref), "read it back"),
    values.client ? step(cmd("task", ref, "--requests"), sent ? "what it asks, and the client's answers once they reply" : request ? "what it asks the client" : "what it will ask the client, once Ferris drafts it") : null,
    values.client && !sent ? step(cmd("task", ref, "--send"), "send it to the client, as you") : null,
    step(cmd("comment", ref, '"..."'), values.client ? "tell the team what the client should send" : "add context for whoever picks it up"),
  ];
  if (values.json) return printJson({ ...(t ?? {}), ...(saved ? { request: saved } : {}), ...(sent ? { sent: true, send: sent } : {}) }, next);
  ok(`Created ${ref} ${body.title}${saved ? ui.dim(` · asks ${requestSummary(saved)}`) : ""}`);
  if (sent) ok(`Sent ${ref} to ${who}`);
  else if (values.client) line(`  ${ui.dim("It waits for review: send it with --send, or a person on the team sends it from the task in the app.")}`);
  printNext(next);
  return 0;
}

export async function runTask(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: TASK_OPTIONS });
  if (values.help || !positionals[0]) return line(TASK_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  if (positionals[0] === "new") {
    const title = positionals.slice(1).join(" ").trim();
    if (!title) throw new CliError('what is the task? ferris task new "Send the revised SOW"');
    if (values.unsend) throw new CliError("--unsend goes on a task that was sent: ferris task T-<n> --unsend");
    return createTask(api, project, title, values);
  }
  const id = await taskId(api, project, positionals[0]);
  const base = `/projects/${project.id}/tasks/${id}`;
  const ref = refOf(positionals[0]);

  const special = ["commit", "blockers", "history", "requests", "unsend"].filter((k) => values[k]);
  const request = requestBody(values);
  const editing = EDIT_FLAGS.some((k) => values[k] !== undefined);
  if (special.length > 1 || (special.length && (editing || request || values.resolution !== undefined || values.reason !== undefined))) throw new CliError("--commit, --blockers, --history, --requests and --unsend each go on their own");
  if (values.since !== undefined && !values.history) throw new CliError("--since goes with --history");
  if (values.blockers) return printBlockers(api, project, id, ref, { json: values.json });
  if (values.history) return printTaskHistory(api, project, id, ref, { since: sinceArg(values.since), json: values.json });
  if (values.commit) return commitTask(api, project, id, ref, values);
  if (values.requests) return printRequests(api, project, id, ref, values);
  if (values.unsend) {
    if (values.send) throw new CliError("--send or --unsend, not both");
    return unsendTask(api, project, id, ref, values);
  }
  if (values.send && !editing && !request) return sendTask(api, project, id, ref, values);
  if (values.owner && values.client) throw new CliError("--owner or --client: a client's task has the client as its one Responsible");

  if (!editing && (values.resolution || values.reason)) throw new CliError("--resolution goes with --status completed, --reason with --status cancelled");
  if (editing || request) {
    requireContext(project.id, id, ref);
    const body = await taskFields(api, project, values);
    let s;
    if (values.status) {
      s = values.status.toLowerCase().replace(/[\s-]/g, "_").replace(/^canceled$/, "cancelled");
      if (!STATUSES.includes(s)) throw new CliError(`status must be one of: ${STATUSES.join(", ")}`);
      if (s === "completed" && !values.resolution) throw new CliError("completing a task needs --resolution: what was done");
      if (s === "cancelled" && !values.reason) throw new CliError("cancelling a task needs --reason: why it is not needed");
      body.status = s;
      if (values.resolution) body.resolution = values.resolution;
      if (values.reason) body.reason = values.reason;
    }
    const contact = values.client ? await contactFor(api, project, values.client) : null;
    if (values.owner || values.client) {
      const who = contact ? contact.actor_id : await actorFor(api, project, values.owner);
      const current = one(await rest(api, base))?.assignees;
      // the change replaces the whole list: without the current one, it would drop everyone else on the task
      if (!Array.isArray(current)) throw new CliError("Ferris did not return this task's people, so its owner can't be changed safely here; use the app");
      body.assignees = [
        { actor_id: who, raci_role: "responsible" },
        ...current.filter((a) => a.actor_id !== who && a.raci_role !== "responsible").map((a) => ({ actor_id: a.actor_id, raci_role: a.raci_role })),
      ];
    }
    if (values.client) body.portal_task_state = STAGED;
    // a change to what a sent task asks is a follow-up: it goes to the client right away
    const clientWork = request || values.send || values.client;
    const [before, cr] = clientWork ? await Promise.all([rest(api, base).then(one), clientRound(api, base)]) : [null, null];
    if (values.client && cr.sent) throw new CliError(`${ref} is already with the client: change who it is with from the task in the app`);
    if (values.send) sendable(before, cr, ref, { request, status: body.status ?? before?.status, staging: Boolean(values.client) });
    const followUp = Boolean(request) && cr.sent;
    // taken back from the client: its round has gone out once, and only the app changes it now
    if (request && !cr.sent && cr.current?.sent_at) throw new CliError(`${ref}'s request has already gone to the client once: change it on the task in the app, or send it again with --send alone`);
    const after = body.status ?? before?.status;
    if (followUp && CLOSED.includes(after)) throw new CliError(`${ref} is ${after}: reopen it to ask the client more`);
    if (followUp && "ask" in request && !request.ask) throw new CliError("a follow-up needs an ask: say what you need from them");
    if (followUp && !cr.answered) throw new CliError(`${ref} is with the client and they haven't answered yet: a follow-up waits for their answer`);
    if (followUp || values.send) {
      const who = contact?.display_name ?? (await clientOf(api, project, before));
      const question = followUp ? `Ask ${who} a follow-up on ${ref}? It goes to them right away` : `Send ${ref} to ${who}? It goes live on their portal`;
      if (!(await confirmSend(question, values))) return declined(values, followUp ? "No follow-up sent." : "Not sent.");
    }
    const t = editing ? one(await rest(api, base, { method: "PATCH", body })) : null;
    if (editing) forgetNextSteps();
    const saved = request ? await writeRequest(api, project, id, request) : null;
    let sentNow = null;
    if (values.send) {
      try {
        sentNow = await sendRequest(api, project, id);
      } catch (e) {
        throw new CliError(`${[t ? "saved the edit" : null, saved ? "saved its request" : null].filter(Boolean).join(" and ") || "nothing changed"}, but ${ref} was not sent: ${e.message}`);
      }
    }
    if (s) setCurrent(project.id, { id, task_number: t?.task_number, title: t?.title }, s);
    const next = [
      step(cmd("task", ref), "read it back"),
      s === "blocked" ? step(cmd("comment", ref, '"blocked on ..."'), "say what it waits on") : null,
      s === "review" ? step(cmd("comment", ref, "--mention", "NAME", '"ready for review"'), "ask someone to check it") : null,
      values.client || request ? step(cmd("task", ref, "--requests"), "what it asks the client") : null,
      (values.client || request) && !followUp && !sentNow ? step(cmd("task", ref, "--send"), "send it to the client, as you") : null,
    ];
    if (values.json) return printJson({ ...(t ?? {}), ...(saved ? { request: saved } : {}), ...(sentNow ? { sent: true, send: sentNow } : followUp && saved?.sent ? { sent: true } : {}) }, next);
    const asked = saved ? (followUp ? `asks a follow-up (round ${saved.round ?? "?"}): ${requestSummary(saved)}` : `asks ${requestSummary(saved)}`) : null;
    const what = [s ? `is now ${s.replace("_", " ")}` : null, ...["title", "description", "priority", "due_date", "deliverable_id"].filter((k) => k in body).map((k) => `${k.replace(/_id$|_date$/, "")} ${body[k] === null ? "cleared" : "set"}`), values.owner ? "owner set" : null, values.client && !sentNow ? "now the client's, waiting for review" : null, asked].filter(Boolean);
    if (what.length) ok(`${ref} ${what.join(", ")}`);
    if (followUp) ok(saved?.sent ? `Sent to ${await clientOf(api, project, before)}` : "Saved; it reaches the client on their next visit to the portal");
    else if (sentNow) ok(`Sent ${ref} to ${contact?.display_name ?? (await clientOf(api, project, before))}`);
    else if (values.client || saved) line(`  ${ui.dim("It waits for review: send it with --send, or a person on the team sends it from the task in the app.")}`);
    printNext(next);
    return 0;
  }

  // the knowledge search needs only the task, so it starts when the task arrives, not after the rest
  const taskP = rest(api, base).then(one);
  const [task, knowledge, c, files, dl, people] = await Promise.all([
    taskP,
    taskP.then((t) => readTaskContext(api, project.id, id, [t?.title, t?.description?.split("\n")[0]].filter(Boolean).join(". "))),
    allComments(api, base).catch(() => []),
    taskAttachments(api, project.id, id).catch(() => []),
    planList(api, project.id, "deliverables").catch(() => []),
    rest(api, `/projects/${project.id}/actors`).catch(() => ({})),
  ]);
  const names = new Map(listOf(people, "actors").map((a) => [a.actor_id, a.display_name]));
  const comments = listOf(c, "comments");
  const del = dl.find((d) => d.id === task?.deliverable_id);
  if (task && del) task.deliverable_title = del.title ?? del.name;
  const next = taskNext(task, ref, files);
  if (values.json) return printJson({ task, ref, comments, attachments: files, knowledge: knowledge.results, knowledge_error: knowledge.failed ?? undefined }, next);
  printTask(task, comments, knowledge, files, names);
  printNext(next);
  return 0;
}

/** "the ask and 2 questions", for the line after a write. */
function requestSummary(r) {
  const n = Array.isArray(r?.questions) ? r.questions.length : 0;
  return [r?.ask ? "the ask" : null, n ? `${n} question${n === 1 ? "" : "s"}` : null].filter(Boolean).join(" and ") || "nothing";
}

/** ferris task T-n --send: the staged client task goes live on the client's portal, as you. */
async function sendTask(api, project, id, ref, values) {
  const base = `/projects/${project.id}/tasks/${id}`;
  const [task, cr] = await Promise.all([rest(api, base).then(one), clientRound(api, base)]);
  sendable(task, cr, ref);
  const who = await clientOf(api, project, task);
  if (!(await confirmSend(`Send ${ref} to ${who}? It goes live on their portal`, values))) return declined(values, "Not sent.");
  const sent = await sendRequest(api, project, id);
  const next = [step(cmd("task", ref, "--requests"), "what it asks, and the answers once they reply")];
  if (values.json) return printJson({ ref, sent: true, send: sent }, next);
  ok(`Sent ${ref} to ${who}`);
  printNext(next);
  return 0;
}

/** ferris task T-n --unsend: a sent client task comes back off the client's portal, silently, as you. */
async function unsendTask(api, project, id, ref, values) {
  requireContext(project.id, id, ref);
  const base = `/projects/${project.id}/tasks/${id}`;
  const [task, cr] = await Promise.all([rest(api, base).then(one), clientRound(api, base)]);
  if (!cr.sent) throw new CliError(`${ref} isn't on the client's portal, so there is nothing to take back`);
  const who = await clientOf(api, project, task);
  const question = `Take ${ref} back from ${who}? It leaves their portal without telling them, and they ${cr.answered ? "already answered it" : "may have seen it"}`;
  if (!(await confirmSend(question, values, "this changes what the client sees"))) return declined(values, "Nothing changed.", { unsent: false });
  const done = await unsendRequest(api, project, id);
  // an answered round sent again would ask the client what they already told us
  const next = [
    cr.answered ? step(cmd("task", ref, "--requests"), "what they answered") : step(cmd("task", ref, "--send"), "send it to the client again, as you"),
    step(cmd("task", ref, "--status", "cancelled", "--reason", '"..."'), "close it for good"),
  ];
  if (values.json) return printJson({ ref, unsent: true, unsend: done }, next);
  ok(`Took ${ref} back from ${who}: it is off their portal${cr.answered ? "; they had already answered it" : ""}`);
  printNext(next);
  return 0;
}

/** One answer as plain text: a choice list joined, a file by its name, yes/no for a tick box. */
export function answerText(a) {
  if (a === null || a === undefined || a === "" || (Array.isArray(a) && !a.length)) return null;
  if (Array.isArray(a)) return a.map((x) => answerText(x) ?? "").filter(Boolean).join(", ");
  if (typeof a === "boolean") return a ? "yes" : "no";
  if (typeof a === "object") return a.filename ?? a.label ?? a.value ?? JSON.stringify(a);
  return String(a);
}

const questionLabel = (q, key) => (typeof q === "string" ? q : q?.label ?? q?.question ?? q?.text ?? key ?? JSON.stringify(q));

/** ferris task T-n --requests: what a client's task asks, round by round, with the client's answers. */
async function printRequests(api, project, id, ref, values) {
  const base = `/projects/${project.id}/tasks/${id}`;
  const [r = {}, t, people] = await Promise.all([
    rest(api, `${base}/requests`).then((x) => x ?? {}),
    rest(api, base).catch(() => null),
    rest(api, `/projects/${project.id}/actors`).catch(() => ({})),
  ]);
  const task = one(t);
  const rounds = Array.isArray(r.rounds) ? r.rounds : [];
  const current = rounds.find((x) => x.round === r.current_round) ?? rounds.at(-1);
  const answered = Boolean(current?.responses?.length);
  const live = r.portal_task_state === "sent";
  const open = !CLOSED.includes(task?.status);
  const next = [
    open && live && answered ? step(cmd("task", ref, "--ask", '"..."'), "ask a follow-up: it goes to the client") : null,
    open && !answered && SENDABLE.includes(r.portal_task_state) && (current?.ask || current?.questions?.length) ? step(cmd("task", ref, "--send"), "send it to the client, as you") : null,
    files(rounds) ? step(cmd("download", ref), "the files the client sent") : null,
    step(cmd("task", ref), "the task with its comments"),
  ];
  if (values.json) return printJson({ ref, ...r }, next);
  line("");
  if (!rounds.length) {
    line(`  ${ref} asks the client nothing yet. ${ui.dim("Write it with --ask and --question, or Ferris drafts it on a client's task.")}`);
    line("");
    printNext(next);
    return 0;
  }
  const names = new Map(listOf(people, "actors").map((a) => [a.actor_id, a.display_name]));
  for (const round of rounds) {
    const responses = round.responses ?? [];
    // unsend keeps the round's sent date: taken back, it waits on nobody
    const waiting = round === current && SENDABLE.includes(r.portal_task_state) ? "taken back" : "waiting on the client";
    const state = !round.sent_at ? "not sent yet" : responses.length ? `sent ${fmtDate(round.sent_at)} · answered` : `sent ${fmtDate(round.sent_at)} · ${waiting}`;
    line(`  ${ui.bold(`Round ${round.round ?? "?"}`)} ${ui.dim(`· ${state}`)}`);
    if (round.ask) line(wrap(plainMarkdown(String(round.ask)), 4));
    const questions = (round.questions ?? []).filter(Boolean);
    if (!responses.length) for (const [i, q] of questions.entries()) line(`    ${i + 1}. ${questionLabel(q)}${q?.type === "file" ? ui.dim(" (a file)") : ""}`);
    for (const resp of responses) {
      const who = names.get(resp.actor_id) ?? "The client";
      line(`    ${ui.dim(`${who} answered ${fmtDate(resp.created_at)}`)}${resp.decision ? ` · ${resp.decision}` : ""}`);
      const answers = resp.answers && typeof resp.answers === "object" ? resp.answers : {};
      const seen = new Set();
      // in the order the questions were asked; answers are keyed by each question's key
      for (const [i, q] of questions.entries()) {
        const key = typeof q === "object" ? q.key ?? q.id : null;
        if (key) seen.add(key);
        const a = key ? answerText(answers[key]) : null;
        line(`    ${i + 1}. ${questionLabel(q, key)}`);
        line(`       ${a ? (q?.type === "file" ? `${a} ${ui.dim("(file)")}` : a) : ui.dim("no answer")}`);
      }
      for (const [key, value] of Object.entries(answers)) if (!seen.has(key)) line(`    ${ui.dim(`${key}:`)} ${answerText(value) ?? ui.dim("no answer")}`);
      if (resp.note) line(`    ${ui.dim("Note:")} ${resp.note}`);
    }
    line("");
  }
  printNext(next);
  return 0;
}

const files = (rounds) => rounds.some((r) => (r.questions ?? []).some((q) => q?.type === "file") && (r.responses ?? []).length);

/** What makes sense after reading a task, from its state. */
function taskNext(t, ref, files = []) {
  const st = t?.status;
  return [
    t?.commitment === "planned" ? step(cmd("task", ref, "--commit"), "Ferris planned it; commit to it as you") : null,
    st === "blocked" ? step(cmd("task", ref, "--blockers"), "what it waits on") : null,
    st === "backlog" || st === "pending" ? step(cmd("task", ref, "--status", "in_progress"), "start it") : null,
    st === "in_progress" ? step(cmd("task", ref, "--status", "review"), "ready for someone to check") : null,
    st === "in_progress" || st === "review" ? step(cmd("task", ref, "--status", "completed", "--resolution", '"..."'), "finish it with what was done") : null,
    files.length ? step(cmd("download", ref, "1"), "save its first attachment") : null,
    step(cmd("comment", ref, '"..."'), "record progress or a question"),
    step(cmd("task", ref, "--history"), "what changed on it"),
  ];
}

/** ferris task T-n --commit: Ferris planned it; committing makes it work someone stands behind. */
async function commitTask(api, project, id, ref, values) {
  requireContext(project.id, id, ref);
  const before = one(await rest(api, `/projects/${project.id}/tasks/${id}`));
  const next = [step(cmd("task", ref), "read it back"), step(cmd("tasks", "--planned"), "other tasks still only planned")];
  if (before?.commitment === "committed") {
    if (values.json) return printJson({ ...before, already_committed: true }, next);
    info(`${ref} is already committed`);
    printNext(next);
    return 0;
  }
  const t = one(await rest(api, `/projects/${project.id}/tasks/${id}/commit`, { method: "POST" }));
  forgetNextSteps();
  if (values.json) return printJson(t ?? {}, next);
  ok(`${ref} committed, as you ${ui.dim("· it is committed work now, not only planned")}`);
  printNext(next);
  return 0;
}

const MAX_ATTACH = 50 * 1024 * 1024; // what Ferris takes for one file

export async function runAttach(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { label: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals.length < 2) return line(TASK_HELP), values.help ? 0 : 1;
  if (positionals.length > 2) throw new CliError("attach one file at a time: ferris attach T-12 report.pdf");
  const file = path.resolve(positionals[1]);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) throw new CliError(`${positionals[1]} does not exist`);
  if (!stat.isFile()) throw new CliError(`${positionals[1]} is not a file`);
  if (stat.size > MAX_ATTACH) throw new CliError(`${path.basename(file)} is ${(stat.size / 1024 / 1024).toFixed(1)} MB; Ferris takes files up to 50 MB`);
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const id = await taskId(api, project, positionals[0]);
  const ref = refOf(positionals[0]);
  requireContext(project.id, id, ref);
  const form = new FormData();
  // Node 20+ streams the file from disk; Node 18 reads it into memory
  const blob = fs.openAsBlob ? await fs.openAsBlob(file) : new Blob([fs.readFileSync(file)]);
  form.append("file", blob, path.basename(file));
  if (values.label) form.append("label", values.label);
  const att = (await rest(api, `/projects/${project.id}/tasks/${id}/attachments`, { method: "POST", body: form, timeoutMs: 10 * 60 * 1000 })) ?? {};
  const next = [step(cmd("task", ref), "see it among the task's attachments"), step(cmd("comment", ref, '"attached ..."'), "say what the file is for")];
  if (values.json) return printJson(att, next);
  ok(`Attached ${att.filename ?? path.basename(file)} to ${ref}${values.label ? ui.dim(` · ${values.label}`) : ""}`);
  printNext(next);
  return 0;
}

export async function runComment(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { mention: { type: "string", multiple: true }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals.length < 2) return line(TASK_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  let text = positionals.slice(1).join(" ").trim();
  if (!text) throw new CliError("the comment is empty");
  // the people to mention are read while the task is found
  const actorsP = values.mention?.length ? rest(api, `/projects/${project.id}/actors`) : null;
  actorsP?.catch(() => {});
  const id = await taskId(api, project, positionals[0]);
  requireContext(project.id, id, refOf(positionals[0]));
  const mentions = [];
  if (values.mention?.length) {
    const actors = listOf(await actorsP, "actors").filter((a) => a.actor_type !== "agent");
    for (const q of values.mention) {
      const a = actors.find((x) => x.actor_id === q) ?? match(actors, q, (x) => x.display_name ?? "");
      if (!a) throw new CliError(`no one in ${project.name} matches "${q}"`);
      mentions.push(a.actor_id);
    }
    text = `${mentions.map((m) => `@[${m}]`).join(" ")} ${text}`;
  }
  const r = await rest(api, `/projects/${project.id}/tasks/${id}/comments`, {
    method: "POST",
    body: { body: text, ...(mentions.length ? { mention_actor_ids: mentions } : {}) },
  });
  const ref = refOf(positionals[0]);
  const next = [step(cmd("task", ref), "the task with its latest comments")];
  if (values.json) return printJson(r ?? {}, next);
  ok(`Commented on ${ref}${mentions.length ? ui.dim(` · ${mentions.length} mentioned`) : ""}`);
  printNext(next);
  return 0;
}

export async function runSearch(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { task: { type: "string" }, limit: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const query = positionals.join(" ").trim();
  if (values.help || !query) return line(TASK_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const [results, id] = await Promise.all([searchKnowledge(api, project.id, query, Math.min(50, Number(values.limit) || 8)), values.task ? taskId(api, project, values.task) : null]);
  if (id) markContextRead(project.id, id);
  const next = [step(cmd("research", arg(query)), "also the software banks (and --org the organization)")];
  if (values.json) return printJson({ query, results }, next);
  line("");
  printKnowledge(results, { title: `What ${project.name} knows about "${query}"`, max: 50 });
  line("");
  printNext(next);
  return 0;
}

const KIND = { member: "Team", contact: "Client contacts", agent: "Ferris agents" };

export async function runPeople(args) {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return line(TASK_HELP), 0;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const actors = listOf(await rest(api, `/projects/${project.id}/actors`), "actors");
  const me = actors.find((a) => a.is_you);
  const next = [
    me ? step(cmd("tasks", "--mine"), "your tasks here") : null,
    step(cmd("people", "add", "NAME"), "put someone from your organization on the project"),
    step(cmd("contact", "add", '"First Last"', "--email", "E"), "add a client contact"),
  ];
  if (values.json) return printJson({ project, actors }, next);
  line("");
  const groups = {};
  for (const a of actors) (groups[a.actor_type] ??= []).push(a);
  const order = [...Object.keys(KIND), ...Object.keys(groups).filter((k) => !KIND[k])];
  for (const k of order) {
    if (!groups[k]?.length) continue;
    line(`  ${ui.bold(KIND[k] ?? k)}`);
    for (const a of groups[k].sort((x, y) => String(x.display_name).localeCompare(String(y.display_name)))) {
      const extra = a.is_you ? "you" : "";
      line(`    ${a.display_name ?? a.actor_id}${extra ? `  ${ui.dim(extra)}` : ""}`);
    }
  }
  line("");
  printNext(next);
  return 0;
}
