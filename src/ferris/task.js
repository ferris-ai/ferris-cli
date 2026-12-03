// ferris task / ferris comment: one task in the linked project, as the agent works on it. Reading it, changing its
// status, and commenting on it are the only task changes the CLI makes outside Flow's buttons.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { line, ok, ui } from "../ui.js";
import { listOf, rest } from "./client.js";
import { match, needSignIn } from "./commands.js";
import { printKnowledge, readTaskContext, requireContext, searchKnowledge, markContextRead } from "./knowledge.js";
import { orgProjects, readCache, readLink, writeCache } from "./workspace.js";
import { printAttachments, taskAttachments } from "./download.js";

export const TASK_HELP = `ferris task <T-123> [--project NAME] [--json]
  One task: its title, status, priority, dates, description, attachments, latest comments, and what the project knows about it
  (meetings, documents and notes). Reading it is what lets the commands below change it, for the next two hours.
ferris task <T-123> --status in_progress|review|blocked|completed|pending [--resolution TEXT]
  Change its status, as you. completed needs --resolution (what was done). Cancelling is not done here: use Flow's
  "Not needed" button, or the app.
ferris comment <T-123> [--mention NAME]... [--project NAME] [--] <text>
  Comment on the task, as you. --mention notifies that person.
ferris search <query> [--task T-123] [--limit N] [--project NAME] [--json]
  Search what the project knows. --task counts as reading that task's context.
Text that starts with "-" (a markdown list) goes after --: ferris comment T-12 -- "- exported the file". An option
value that starts with "-" takes =: --resolution="- did x".`;

const STATUSES = ["backlog", "pending", "in_progress", "review", "blocked", "completed"];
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

const ALL_STATUSES = ["backlog", "pending", "in_progress", "review", "blocked", "completed", "cancelled"];

/** T-123, 123 or a task id → the task's id. */
export async function taskId(api, project, ref) {
  if (!ref) throw new CliError("which task? Pass its number, like T-123");
  if (UUID.test(ref)) return ref;
  const n = Number(String(ref).replace(/^t-?/i, ""));
  if (!Number.isInteger(n)) throw new CliError(`"${ref}" is not a task number`);
  // the list defaults to open board work; a T-number can also be an issue, a people approval or cancelled
  for (const kind of ["general", "issue", "administrative"]) {
    for (let offset = 0; offset < 5000; offset += 200) {
      const body = await rest(api, `/projects/${project.id}/tasks`, { query: { kind, status: ALL_STATUSES, limit: 200, offset } });
      const tasks = listOf(body, "tasks");
      const hit = tasks.find((t) => t.task_number === n);
      if (hit) return hit.id;
      if (tasks.length < 200) break;
    }
  }
  throw new CliError(`T-${n} is not a task in ${project.name}`);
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
const fmtDate = (d) => (d ? String(d).slice(0, 10) : "");

function printTask(t, comments, knowledge, attachments) {
  line("");
  line(`  ${ui.accent(`T-${t.task_number ?? "?"}`)} ${ui.bold(t.title ?? "")}`);
  const facts = [t.status?.replace("_", " "), t.priority, t.due_date ? `due ${fmtDate(t.due_date)}` : null].filter(Boolean);
  if (facts.length) line(`  ${ui.dim(facts.join(" · "))}`);
  if (t.description) {
    line("");
    for (const l of String(t.description).split("\n").slice(0, 30)) line(`  ${l}`);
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
      const who = c.author_name ?? c.author?.display_name ?? c.actor_name ?? "";
      line(`    ${ui.dim(`${who}${who ? " · " : ""}${fmtDate(c.created_at)}`)}`);
      line(`    ${String(c.body ?? "").split("\n").join("\n    ")}`);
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

export async function runTask(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" }, resolution: { type: "string" }, project: { type: "string" }, json: { type: "boolean" },
      api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !positionals[0]) return line(TASK_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const id = await taskId(api, project, positionals[0]);
  const base = `/projects/${project.id}/tasks/${id}`;

  if (values.status) {
    requireContext(project.id, id, refOf(positionals[0]));
    const s = values.status.toLowerCase().replace(/[\s-]/g, "_");
    if (s === "cancelled") throw new CliError(`cancelling is not done here: use Flow's "Not needed" button, or the app`);
    if (!STATUSES.includes(s)) throw new CliError(`status must be one of: ${STATUSES.join(", ")}`);
    if (s === "completed" && !values.resolution) throw new CliError("completing a task needs --resolution: what was done");
    const t = one(await rest(api, base, { method: "PATCH", body: { status: s, ...(values.resolution ? { resolution: values.resolution } : {}) } }));
    setCurrent(project.id, { id, task_number: t?.task_number, title: t?.title }, s);
    if (values.json) return line(JSON.stringify(t, null, 1)), 0;
    ok(`T-${t?.task_number ?? positionals[0].replace(/^t-?/i, "")} is now ${s.replace("_", " ")}`);
    return 0;
  }

  const [t, c, files] = await Promise.all([
    rest(api, base),
    allComments(api, base).catch(() => []),
    taskAttachments(api, project.id, id).catch(() => []),
  ]);
  const task = one(t);
  const comments = listOf(c, "comments");
  const knowledge = await readTaskContext(api, project.id, id, [task?.title, task?.description?.split("\n")[0]].filter(Boolean).join(". "));
  if (values.json) return line(JSON.stringify({ task, comments, attachments: files, knowledge: knowledge.results, knowledge_error: knowledge.failed ?? undefined }, null, 1)), 0;
  printTask(task, comments, knowledge, files);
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
  const id = await taskId(api, project, positionals[0]);
  requireContext(project.id, id, refOf(positionals[0]));
  let text = positionals.slice(1).join(" ").trim();
  if (!text) throw new CliError("the comment is empty");
  const mentions = [];
  if (values.mention?.length) {
    const actors = listOf(await rest(api, `/projects/${project.id}/actors`), "actors").filter((a) => a.actor_type !== "agent");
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
  if (values.json) return line(JSON.stringify(r, null, 1)), 0;
  ok(`Commented on ${refOf(positionals[0])}${mentions.length ? ui.dim(` · ${mentions.length} mentioned`) : ""}`);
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
  const results = await searchKnowledge(api, project.id, query, Math.min(50, Number(values.limit) || 8));
  if (values.task) markContextRead(project.id, await taskId(api, project, values.task));
  if (values.json) return line(JSON.stringify({ results }, null, 1)), 0;
  line("");
  printKnowledge(results, { title: `What ${project.name} knows about "${query}"`, max: 50 });
  line("");
  return 0;
}
