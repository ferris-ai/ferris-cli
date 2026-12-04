// ferris plan / deliverable / milestone / requirement: the project's plan as Ferris keeps it (deliverables grouped by
// workstream, milestones, requirements), and the status and date changes a team member makes to it day to day.
// Creating or removing plan items stays in the app.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { closePrompts, confirm, info, line, ok, ui } from "../ui.js";
import { listOf, rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { projectFor } from "./task.js";
import { projectDetails, readLink, taskPages } from "./workspace.js";
import { fmtDate, isDay, localDay, nameOf, OPEN_TASKS, statusText as status, tref } from "./format.js";
import { actorNames, relationSides, taskRelations, taskResolver } from "./history.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { plannedTag } from "./commands.js";

export const PLAN_HELP = `ferris plan [--project NAME] [--json]
  The project's plan: milestones, deliverables by workstream (status, due date, Ferris's progress note) and how many
  requirements are done.
ferris deliverable [NAME|N] [--status S] [--due DATE|none] [--start DATE|none] [--priority P] [--project NAME] [--json]
  No NAME: the deliverables, numbered. NAME (or its number): one deliverable, what it waits on and blocks, its tasks
  done, its open tasks with their owners, what blocked tasks wait on, and who holds the work.
  --status backlog|pending|in_progress|blocked|completed, --due/--start YYYY-MM-DD (none clears) change it, as you.
ferris milestone [NAME|N] [--status planned|in_progress|met|missed] [--date DATE|none] [--project NAME] [--json]
  No NAME: the milestones. NAME: its date, days left and what is left on each of its deliverables. With a change:
  update one, as you.
ferris requirement [NAME|N] [--done [--date DATE] | --status proposed|confirmed|withdrawn] [--project NAME] [--json]
  No NAME: the requirements. NAME: its acceptance criteria and what is left on the deliverables that meet it.
  --done marks one met (today, or --date); --status withdrawn withdraws it.
ferris deliverable|milestone NAME --cancel [--yes]
  Cancel it, as you. It says what will be cancelled first; off a terminal it needs --yes.
Creating plan items is done in the app.`;

const DELIVERABLE_STATUSES = ["backlog", "pending", "in_progress", "blocked", "completed"];
const MILESTONE_STATUSES = ["planned", "in_progress", "met", "missed"];
const REQUIREMENT_STATUSES = ["proposed", "confirmed", "withdrawn"]; // done goes through --done, with its date

/** YYYY-MM-DD, or null for "none" (clears the date). */
function dateArg(v, flag) {
  if (v === undefined) return undefined;
  if (/^(none|clear|-)$/i.test(v)) return null;
  if (!isDay(v)) throw new CliError(`${flag} must be a date like 2026-12-15, or none`);
  return v;
}

function statusArg(v, allowed, what) {
  if (v === undefined) return undefined;
  const s = v.toLowerCase().replace(/[\s-]/g, "_");
  if (s === "cancelled" || s === "canceled") {
    throw new CliError(what === "requirement" ? "a requirement is withdrawn, not cancelled: --status withdrawn" : `cancel a ${what} with --cancel`);
  }
  if (!allowed.includes(s)) throw new CliError(`${what} status must be one of: ${allowed.join(", ")}`);
  return s;
}

/** One of the project's plan lists: deliverables, milestones, workstreams or requirements. */
export async function planList(api, projectId, kind) {
  const out = [];
  const seen = new Set();
  for (let offset = 0; offset < 2000; offset += 200) {
    const page = listOf(await rest(api, `/projects/${projectId}/${kind}`, { query: { limit: 200, offset } }), kind);
    // a route that sends the whole list whatever the offset would repeat it: stop when a page brings nothing new
    const fresh = page.filter((x) => !seen.has(x.id) && seen.add(x.id));
    out.push(...fresh);
    if (page.length < 200 || !fresh.length) break;
  }
  return out;
}

/**
 * The open (not cancelled) deliverables in the order `ferris plan` and `ferris deliverable` number them, so a number
 * means the same deliverable in every command.
 */
export async function numberedDeliverables(api, projectId) {
  const [all, workstreams] = await Promise.all([planList(api, projectId, "deliverables"), planList(api, projectId, "workstreams")]);
  return { items: orderDeliverables(all.filter((d) => d.status !== "cancelled"), workstreams), workstreams, all };
}

/** Deliverables in a stable order: by workstream name, then due date, then title. The numbers people see follow it. */
export function orderDeliverables(items, workstreams = []) {
  const ws = Object.fromEntries(workstreams.map((w) => [w.id, w.name ?? ""]));
  return [...items].sort((a, b) =>
    (ws[a.workstream_id] ?? "~").localeCompare(ws[b.workstream_id] ?? "~") ||
    String(a.due_date || "9").localeCompare(String(b.due_date || "9")) ||
    nameOf(a).localeCompare(nameOf(b)));
}
const orderMilestones = (items) => [...items].sort((a, b) => String(a.target_date || "9").localeCompare(String(b.target_date || "9")) || nameOf(a).localeCompare(nameOf(b)));
const orderRequirements = (items) => [...items].sort((a, b) => (a.sort_order ?? 1e9) - (b.sort_order ?? 1e9) || nameOf(a).localeCompare(nameOf(b)));

/** One item by its number in the list, id, exact name or a name fragment that matches only it. */
export function pickItem(items, ref, what) {
  const r = String(ref).trim();
  const named = items.find((x) => nameOf(x).trim() === r);
  if (named) return named;
  if (/^\d+$/.test(r)) {
    const hit = items[Number(r) - 1];
    if (!hit) throw new CliError(`there is no ${what} ${r} (${items.length} in the list)`);
    return hit;
  }
  const lower = r.toLowerCase();
  const exact = items.find((x) => x.id === r) ?? items.find((x) => nameOf(x).toLowerCase() === lower);
  if (exact) return exact;
  const hits = items.filter((x) => nameOf(x).toLowerCase().includes(lower));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new CliError(`"${r}" matches ${hits.length} ${what}s: ${hits.slice(0, 5).map(nameOf).join("; ")}. Use its number`);
  throw new CliError(`no ${what} matches "${r}"`);
}

const note = (x) => (x.progress_note ? String(x.progress_note).split("\n")[0] : "");

function printNote(x, indent) {
  const n = note(x);
  if (n) line(`${indent}${ui.dim(`↳ ${n.length > 140 ? `${n.slice(0, 139)}…` : n}`)}`);
}

function deliverableLine(d, i, indent = "    ") {
  const tail = [status(d.status), d.due_date ? `due ${fmtDate(d.due_date)}` : null].filter(Boolean).join(" · ");
  const st = d.status === "blocked" ? ui.warn(tail) : ui.dim(tail);
  line(`${indent}${ui.dim(String(i + 1).padStart(3))}  ${nameOf(d)}  ${st}`);
  printNote(d, `${indent}     `);
}

function requirementCounts(reqs) {
  const c = {};
  for (const r of reqs) c[r.status ?? "proposed"] = (c[r.status ?? "proposed"] ?? 0) + 1;
  return ["done", "confirmed", "proposed", "withdrawn"].filter((s) => c[s]).map((s) => `${c[s]} ${s}`).join(" · ");
}

async function context(values) {
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  return { api, project };
}

export async function runPlan(args) {
  const { values } = parseArgs({ args, options: { project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return line(PLAN_HELP), 0;
  const { api, project } = await context(values);
  const [{ items: deliverables, workstreams }, milestones, requirements] = await Promise.all([
    numberedDeliverables(api, project.id),
    planList(api, project.id, "milestones"),
    planList(api, project.id, "requirements"),
  ]);
  const ms = orderMilestones(milestones.filter((m) => m.status !== "cancelled"));
  const nextMs = ms.find((m) => m.status !== "met" && m.status !== "missed");
  const blocked = deliverables.find((d) => d.status === "blocked");
  const next = [
    blocked ? step(cmd("deliverable", arg(nameOf(blocked))), "blocked: what is left on it") : null,
    nextMs ? step(cmd("milestone", arg(nameOf(nextMs))), "the next milestone and what is left for it") : null,
    step(cmd("deps", "--open"), "which requirements still need work"),
    step(cmd("changes"), "what changed in the plan this week"),
  ];
  if (values.json) {
    return printJson({ project, deliverables: deliverables.map((d, i) => ({ ...d, number: i + 1 })), milestones: ms, workstreams, requirements: orderRequirements(requirements) }, next);
  }
  line("");
  line(`  ${ui.bold(project.name)} ${ui.dim("· plan")}`);
  if (ms.length) {
    line("");
    line(`  ${ui.bold("Milestones")}`);
    for (const m of ms) {
      const tail = [status(m.status), m.target_date ? fmtDate(m.target_date) : "no date", m.date_source === "client" ? "client date" : null].filter(Boolean).join(" · ");
      line(`    ${nameOf(m)}  ${m.status === "missed" ? ui.warn(tail) : ui.dim(tail)}`);
      printNote(m, "      ");
    }
  }
  line("");
  line(`  ${ui.bold("Deliverables")} ${ui.dim(String(deliverables.length))}`);
  if (!deliverables.length) info("None yet");
  const wsName = Object.fromEntries(workstreams.map((w) => [w.id, w.name]));
  let group;
  deliverables.forEach((d, i) => {
    const g = wsName[d.workstream_id] ?? (workstreams.length ? "No workstream" : null);
    if (g && g !== group) {
      group = g;
      line(`    ${ui.accent(g)}`);
    }
    deliverableLine(d, i, g ? "      " : "    ");
  });
  if (requirements.length) {
    line("");
    line(`  ${ui.bold("Requirements")} ${ui.dim(requirementCounts(requirements))}`);
  }
  line("");
  if (deliverables.length) info("ferris deliverable <number> shows one with its open tasks");
  line("");
  printNext(next);
  return 0;
}

// ---- what is left on a deliverable (ferris deliverable, milestone and requirement all show it)

const daysLeft = (d) => Math.round((Date.parse(`${String(d).slice(0, 10)}T12:00:00Z`) - Date.parse(`${localDay()}T12:00:00Z`)) / 86400000);
const ownerOf = (t) => (t.assignees || []).find((a) => a.raci_role === "responsible") ?? (t.assignees || [])[0] ?? null;

const LIVE_TASKS = [...OPEN_TASKS, "completed"];

/** Each deliverable's open and done tasks: one deliverable's list, or the project's once, grouped, for several. */
async function tasksByDeliverable(api, projectId, deliverables) {
  if (deliverables.length === 1) {
    const d = deliverables[0];
    const tasks = await taskPages(api, projectId, { deliverable_id: d.id, status: LIVE_TASKS }, 2000);
    // a server without the deliverable filter sends rows without the field: say so, not count the whole project
    if (tasks.some((t) => !("deliverable_id" in t))) throw new CliError("this Ferris server does not filter tasks by deliverable yet");
    return [tasks.filter((t) => t.deliverable_id === d.id)];
  }
  if (!deliverables.length) return [];
  const all = await taskPages(api, projectId, { status: LIVE_TASKS });
  return deliverables.map((d) => all.filter((t) => t.deliverable_id === d.id));
}

const taskView = (id, t) => ({ id, task_number: t?.task_number ?? null, ref: tref(t), title: t?.title ?? null, status: t?.status ?? null });

/**
 * What is left on each deliverable: tasks done of total, the open tasks with their owners (the Responsible, else the
 * first person on it), what each blocked task waits on (relations are read for blocked tasks only) and who holds the
 * open work.
 */
export async function deliverableWork(api, projectId, deliverables) {
  const [lists, names] = await Promise.all([tasksByDeliverable(api, projectId, deliverables), actorNames(api, projectId)]);
  const resolve = taskResolver(api, projectId, lists.flat());
  return Promise.all(deliverables.map(async (d, i) => {
    const tasks = lists[i];
    const openTasks = await Promise.all(tasks.filter((t) => OPEN_TASKS.includes(t.status)).map(async (t) => {
      const o = ownerOf(t);
      const row = {
        ...taskView(t.id, t), commitment: t.commitment ?? null, due_date: t.due_date ?? null,
        owner_actor_id: o?.actor_id ?? null, owner_name: o ? names.get(o.actor_id) ?? null : null,
      };
      if (t.status === "blocked") {
        try {
          const ids = relationSides(await taskRelations(api, projectId, t.id), t.id).waitsOn;
          row.waits_on = await Promise.all(ids.map(async (id) => taskView(id, await resolve(id))));
        } catch {
          row.waits_on = null; // could not be read; said so in the output
        }
      }
      return row;
    }));
    const people = {};
    for (const t of openTasks) {
      const p = (people[t.owner_actor_id ?? ""] ??= { actor_id: t.owner_actor_id, name: t.owner_name ?? (t.owner_actor_id ? "someone" : "no owner"), open: 0 });
      p.open += 1;
    }
    return {
      deliverable: { id: d.id, title: nameOf(d), status: d.status, due_date: d.due_date ?? null },
      tasks: { done: tasks.filter((t) => t.status === "completed").length, total: tasks.length },
      open_tasks: openTasks,
      people: Object.values(people).sort((a, b) => b.open - a.open || a.name.localeCompare(b.name)),
    };
  }));
}

function printWork(w, indent, { header }) {
  const d = w.deliverable;
  if (header) {
    const tail = [status(d.status), d.due_date ? `due ${fmtDate(d.due_date)}` : null, `${w.tasks.done}/${w.tasks.total} tasks done`].filter(Boolean).join(" · ");
    line(`${indent}${ui.bold(d.title)}  ${d.status === "blocked" ? ui.warn(tail) : ui.dim(tail)}`);
  } else {
    line(`${indent}${ui.bold("Tasks")} ${ui.dim(`${w.tasks.done}/${w.tasks.total} done`)}`);
  }
  line(`${indent}${ui.bold("Open tasks")} ${ui.dim(String(w.open_tasks.length))}`);
  if (!w.open_tasks.length) line(`${indent}  ${ui.dim("None")}`);
  for (const t of w.open_tasks) {
    const tail = [status(t.status), t.due_date ? fmtDate(t.due_date) : null, t.owner_name ?? (t.owner_actor_id ? null : "no owner")].filter(Boolean).join(" · ");
    line(`${indent}  ${ui.dim((t.ref ?? "T-?").padEnd(7))} ${t.title}  ${plannedTag(t)}${t.status === "blocked" ? ui.warn(tail) : ui.dim(tail)}`);
    if (t.status !== "blocked") continue;
    const pad = `${indent}          `;
    if (t.waits_on === null) line(`${pad}${ui.dim("waits on: could not be read")}`);
    else if (!t.waits_on?.length) line(`${pad}${ui.dim("waits on: nothing recorded")}`);
    for (const x of t.waits_on ?? []) line(`${pad}${ui.warn("waits on")} ${x.ref ?? "a task"} ${x.title ?? ""}${x.status ? ui.dim(` (${status(x.status)})`) : ""}`);
  }
  if (w.people.length) line(`${indent}${ui.dim("People:")} ${w.people.map((p) => `${p.name} ${p.open}`).join(" · ")}`);
}

/** Next steps from what is left: a blocked task's blockers, a planned task to commit, the first open task. */
function workNext(works) {
  const open = works.flatMap((w) => w.open_tasks).filter((t) => t.ref);
  const blocked = open.find((t) => t.status === "blocked");
  const planned = open.find((t) => t.commitment === "planned");
  return [
    blocked ? step(cmd("task", blocked.ref, "--blockers"), `${blocked.ref} is blocked: what it waits on`) : null,
    planned ? step(cmd("task", planned.ref), `${planned.ref} is only planned: read it, then --commit`) : null,
    open[0] ? step(cmd("task", open[0].ref), "the first open task") : null,
  ];
}

/** The deliverables this one waits on and the ones it blocks, named from the plan. */
async function deliverableLinks(api, projectId, d, all) {
  try {
    const rels = listOf(await rest(api, `/projects/${projectId}/deliverables/${d.id}/relations`), "relations");
    const sides = relationSides(rels, d.id, "source_deliverable_id", "target_deliverable_id");
    const view = (id) => {
      const x = all.find((y) => y.id === id);
      return { id, title: x ? nameOf(x) : null, status: x?.status ?? null };
    };
    return { waits_on: sides.waitsOn.map(view), blocks: sides.blocks.map(view) };
  } catch (e) {
    return { waits_on: [], blocks: [], error: e.message };
  }
}

/** Show what will be cancelled; go on with --yes, or after a yes on a terminal. False: the person said no. */
async function confirmCancel(what, label, facts, values) {
  if (values.json && !values.yes) throw new CliError(`--json needs --yes to cancel: its output is one JSON object, with no question in it`);
  if (values.yes && values.json) return true;
  line("");
  line(`  ${ui.warn("!")} This cancels the ${what} ${ui.bold(label)}${facts ? ui.dim(`  (${facts})`) : ""}`);
  if (values.yes) return true;
  if (!ui.interactive) throw new CliError(`cancelling needs --yes when no one can be asked: add --yes to cancel the ${what} "${label}"`);
  const yes = await confirm(`Cancel ${label}?`, { yes: false });
  closePrompts();
  if (!yes) info("Nothing was cancelled");
  return yes;
}

async function cancelItem(api, project, kind, item, values) {
  const what = kind.replace(/s$/, "");
  const facts = [status(item.status), item.due_date ? `due ${fmtDate(item.due_date)}` : null, item.target_date ? fmtDate(item.target_date) : null].filter(Boolean).join(" · ");
  if (!(await confirmCancel(what, nameOf(item), facts, values))) return 0;
  const r = await rest(api, `/projects/${project.id}/${kind}/${item.id}`, { method: "DELETE" });
  const next = [step(cmd("plan"), "the plan without it"), step(cmd("changes", "--kind", kind), "the change, recorded")];
  if (values.json) return printJson({ ...(r?.[what] ?? (r && typeof r === "object" ? r : {})), id: item.id, title: nameOf(item), cancelled: true }, next);
  ok(`Cancelled the ${what} ${nameOf(item)}, as you`);
  printNext(next);
  return 0;
}

export async function runDeliverable(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" }, due: { type: "string" }, start: { type: "string" }, priority: { type: "string" },
      cancel: { type: "boolean" }, yes: { type: "boolean", short: "y" },
      project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(PLAN_HELP), 0;
  const change = {
    status: statusArg(values.status, DELIVERABLE_STATUSES, "deliverable"),
    due_date: dateArg(values.due, "--due"),
    start_date: dateArg(values.start, "--start"),
    priority: values.priority === undefined ? undefined : priorityArg(values.priority),
  };
  for (const k of Object.keys(change)) if (change[k] === undefined) delete change[k];
  if (values.cancel && Object.keys(change).length) throw new CliError("--cancel goes on its own");
  const { api, project } = await context(values);
  const { items, workstreams, all } = await numberedDeliverables(api, project.id);
  if (!positionals.length) {
    if (Object.keys(change).length || values.cancel) throw new CliError("which deliverable? Pass its name or number (ferris deliverable lists them)");
    const first = items.find((d) => d.status !== "completed");
    const next = [first ? step(cmd("deliverable", arg(nameOf(first))), "what is left on it") : null, step(cmd("deps", "--open"), "which requirements they serve")];
    if (values.json) return printJson({ project, deliverables: items.map((d, i) => ({ ...d, number: i + 1 })) }, next);
    line("");
    if (!items.length) info(`${project.name} has no deliverables yet`);
    items.forEach((d, i) => deliverableLine(d, i, "  "));
    line("");
    printNext(next);
    return 0;
  }
  const d = pickItem(items, positionals.join(" "), "deliverable");
  const base = `/projects/${project.id}/deliverables/${d.id}`;
  if (values.cancel) return cancelItem(api, project, "deliverables", d, values);
  if (Object.keys(change).length) {
    const r = await rest(api, base, { method: "PATCH", body: change });
    const after = r?.deliverable ?? r ?? {};
    const next = [step(cmd("deliverable", arg(nameOf(d))), "read it back")];
    if (values.json) return printJson(after, next);
    ok(`${nameOf(d)}: ${describe(change)}`);
    printNext(next);
    return 0;
  }
  const [[work], links] = await Promise.all([deliverableWork(api, project.id, [d]), deliverableLinks(api, project.id, d, all)]);
  const next = [
    ...links.waits_on.filter((x) => x.status !== "completed" && x.title).slice(0, 1).map((x) => step(cmd("deliverable", arg(x.title)), "what it waits on")),
    ...workNext([work]),
  ];
  if (values.json) return printJson({ ...work, deliverable: d, links }, next);
  const ws = workstreams.find((w) => w.id === d.workstream_id);
  line("");
  line(`  ${ui.bold(nameOf(d))}`);
  const facts = [status(d.status), d.priority, d.start_date ? `starts ${fmtDate(d.start_date)}` : null, d.due_date ? `due ${fmtDate(d.due_date)}` : null, ws ? `workstream ${ws.name}` : null].filter(Boolean);
  line(`  ${ui.dim(facts.join(" · "))}`);
  if (d.description) {
    line("");
    for (const l of String(d.description).split("\n").slice(0, 15)) line(`  ${l}`);
  }
  if (d.progress_note) {
    line("");
    line(`  ${ui.bold("Where it stands")} ${ui.dim("(Ferris's progress note)")}`);
    for (const l of String(d.progress_note).split("\n").slice(0, 15)) line(`  ${l}`);
  }
  if (links.waits_on.length || links.blocks.length) {
    line("");
    const names = (xs) => xs.map((x) => `${x.title ?? "a deliverable not in the plan"}${x.status ? ui.dim(` (${status(x.status)})`) : ""}`).join(", ");
    if (links.waits_on.length) line(`  ${ui.bold("Waits on")} ${names(links.waits_on)}`);
    if (links.blocks.length) line(`  ${ui.bold("Blocks")} ${names(links.blocks)}`);
  }
  line("");
  printWork(work, "  ", { header: false });
  line("");
  printNext(next);
  return 0;
}

function priorityArg(v) {
  const p = v.toLowerCase();
  if (!["critical", "high", "medium", "low"].includes(p)) throw new CliError("priority must be critical, high, medium or low");
  return p;
}

function describe(change) {
  return Object.entries(change)
    .map(([k, v]) => `${k.replace(/_date$/, "").replace("target", "date").replace("met_at", "met on").replace("_", " ")} ${v === null ? "cleared" : status(v)}`)
    .join(", ");
}

/** The what-is-left block under a milestone or a requirement: each of its deliverables, then the next steps. */
async function printLeft(api, project, deliverables, empty) {
  const works = await deliverableWork(api, project.id, deliverables);
  line("");
  line(`  ${ui.bold("What is left")} ${ui.dim(`${deliverables.length} deliverable${deliverables.length === 1 ? "" : "s"}`)}`);
  if (!works.length) info(empty);
  for (const w of works) {
    line("");
    printWork(w, "    ", { header: true });
  }
  line("");
  return works;
}

export async function runMilestone(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      status: { type: "string" }, date: { type: "string" }, cancel: { type: "boolean" }, yes: { type: "boolean", short: "y" },
      project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(PLAN_HELP), 0;
  const change = { status: statusArg(values.status, MILESTONE_STATUSES, "milestone"), target_date: dateArg(values.date, "--date") };
  for (const k of Object.keys(change)) if (change[k] === undefined) delete change[k];
  if (values.cancel && Object.keys(change).length) throw new CliError("--cancel goes on its own");
  const { api, project } = await context(values);
  const detail = positionals.length && !values.cancel && !Object.keys(change).length;
  const [all, dels] = await Promise.all([planList(api, project.id, "milestones"), detail ? planList(api, project.id, "deliverables") : null]);
  const items = orderMilestones(all.filter((m) => m.status !== "cancelled"));
  if (!positionals.length) {
    if (Object.keys(change).length || values.cancel) throw new CliError("which milestone? Pass its name or number (ferris milestone lists them)");
    const upcoming = items.find((m) => m.status !== "met" && m.status !== "missed");
    const next = [upcoming ? step(cmd("milestone", arg(nameOf(upcoming))), "what is left for the next one") : null, step(cmd("forecast"), "the odds of making each date")];
    if (values.json) return printJson({ project, milestones: items.map((m, i) => ({ ...m, number: i + 1 })) }, next);
    line("");
    if (!items.length) info(`${project.name} has no milestones yet`);
    items.forEach((m, i) => {
      line(`  ${ui.dim(String(i + 1).padStart(3))}  ${nameOf(m)}  ${ui.dim([status(m.status), m.target_date ? fmtDate(m.target_date) : "no date"].join(" · "))}`);
      printNote(m, "       ");
    });
    line("");
    printNext(next);
    return 0;
  }
  const m = pickItem(items, positionals.join(" "), "milestone");
  if (values.cancel) return cancelItem(api, project, "milestones", m, values);
  if (detail) {
    const ids = m.deliverable_ids ?? [];
    const mine = orderDeliverables(dels.filter((d) => ids.includes(d.id) && d.status !== "cancelled"));
    const left = m.target_date ? daysLeft(m.target_date) : null;
    const when = left === null ? null : left > 0 ? `${left} day${left === 1 ? "" : "s"} left` : left === 0 ? "today" : `${-left} day${left === -1 ? "" : "s"} past`;
    if (values.json) {
      const works = await deliverableWork(api, project.id, mine);
      return printJson({ milestone: m, days_left: left, deliverables: works }, [...workNext(works), step(cmd("forecast"), "the odds of making the date")]);
    }
    line("");
    line(`  ${ui.bold(nameOf(m))}`);
    line(`  ${ui.dim([status(m.status), m.target_date ? `target ${fmtDate(m.target_date)}` : "no date", m.date_source === "client" ? "client date" : null, m.status === "met" ? null : when].filter(Boolean).join(" · "))}`);
    if (m.description) line(`  ${m.description}`);
    if (m.progress_note) {
      line("");
      line(`  ${ui.bold("Where it stands")}`);
      line(`  ${m.progress_note}`);
    }
    const works = await printLeft(api, project, mine, "No deliverables are on this milestone");
    printNext([...workNext(works), step(cmd("forecast"), "the odds of making the date")]);
    return 0;
  }
  const r = await rest(api, `/projects/${project.id}/milestones/${m.id}`, { method: "PATCH", body: change });
  const next = [step(cmd("milestone", arg(nameOf(m))), "read it back")];
  if (values.json) return printJson(r?.milestone ?? r ?? {}, next);
  ok(`${nameOf(m)}: ${describe(change)}`);
  printNext(next);
  return 0;
}

export async function runRequirement(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      done: { type: "boolean" }, date: { type: "string" }, status: { type: "string" },
      project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(PLAN_HELP), 0;
  if (values.done && values.status) throw new CliError("pass --done or --status, not both");
  if (values.date && !values.done) throw new CliError("--date goes with --done");
  if (values.done && values.date !== undefined && dateArg(values.date, "--date") === null) throw new CliError("--done needs a date: leave --date out for today");
  if (values.status && /^done$/i.test(values.status)) throw new CliError("use --done to mark a requirement met (with --date, or today)");
  const change = values.done
    ? { status: "done", met_at: dateArg(values.date, "--date") ?? localDay() }
    : values.status ? { status: statusArg(values.status, REQUIREMENT_STATUSES, "requirement") } : {};
  const { api, project } = await context(values);
  const detail = positionals.length && !Object.keys(change).length;
  const [all, dels] = await Promise.all([planList(api, project.id, "requirements"), detail ? planList(api, project.id, "deliverables") : null]);
  const items = orderRequirements(all);
  if (!positionals.length) {
    if (Object.keys(change).length) throw new CliError("which requirement? Pass its name or number (ferris requirement lists them)");
    const open = items.find((r) => r.status !== "done" && r.status !== "withdrawn");
    const next = [open ? step(cmd("requirement", arg(nameOf(open))), "what is left to meet it") : null, step(cmd("deps", "--open"), "every open requirement with its deliverables")];
    if (values.json) return printJson({ project, requirements: items.map((r, i) => ({ ...r, number: i + 1 })) }, next);
    line("");
    if (!items.length) info(`${project.name} has no requirements yet`);
    items.forEach((r, i) => {
      const tail = [status(r.status), r.met_at ? `met ${fmtDate(r.met_at)}` : null, r.requirement_type].filter(Boolean).join(" · ");
      line(`  ${ui.dim(String(i + 1).padStart(3))}  ${nameOf(r)}  ${ui.dim(tail)}`);
    });
    line("");
    printNext(next);
    return 0;
  }
  const r = pickItem(items, positionals.join(" "), "requirement");
  if (detail) {
    const mine = orderDeliverables(dels.filter((d) => (d.requirement_ids ?? []).includes(r.id) && d.status !== "cancelled"));
    const doneNext = r.status !== "done" && mine.length && mine.every((d) => d.status === "completed") ? step(cmd("requirement", arg(nameOf(r)), "--done"), "every deliverable for it is complete") : null;
    if (values.json) {
      const works = await deliverableWork(api, project.id, mine);
      return printJson({ requirement: r, deliverables: works }, [doneNext, ...workNext(works)]);
    }
    line("");
    line(`  ${ui.bold(nameOf(r))}`);
    line(`  ${ui.dim([status(r.status), r.requirement_type, r.met_at ? `met ${fmtDate(r.met_at)}` : null].filter(Boolean).join(" · "))}`);
    if (r.description) line(`  ${r.description}`);
    if (r.acceptance_criteria) {
      line("");
      line(`  ${ui.bold("Acceptance criteria")}`);
      line(`  ${r.acceptance_criteria}`);
    }
    if (r.progress_note) {
      line("");
      line(`  ${ui.bold("Where it stands")}`);
      line(`  ${r.progress_note}`);
    }
    const works = await printLeft(api, project, mine, "No deliverable meets it yet");
    printNext([doneNext, ...workNext(works)]);
    return 0;
  }
  const res = await rest(api, `/projects/${project.id}/requirements/${r.id}`, { method: "PATCH", body: change });
  const next = [step(cmd("requirement", arg(nameOf(r))), "read it back"), step(cmd("deps"), "how the plan stands now")];
  if (values.json) return printJson(res?.requirement ?? res ?? {}, next);
  ok(`${nameOf(r)}: ${values.done ? `done (met ${change.met_at})` : describe(change)}`);
  printNext(next);
  return 0;
}

export const DEPS_HELP = `ferris deps [--requirement NAME|N] [--open] [--project NAME] [--json]
  How the plan hangs together, like the app's Dependencies view: the goal, each requirement, the deliverables that
  meet it (with their milestones) and how many of each deliverable's tasks are done.
  --requirement: one requirement only. --open: leave out met requirements and completed deliverables.
  ferris deliverable <name> shows one deliverable's open tasks; ferris task T-n --blockers what a task waits on.`;

const REQ_ICON = { done: "✓" };
const DEL_ICON = { completed: "✓", in_progress: "◐", blocked: "!" };

/** The goal line: the project's description, first line. Absent when the server does not return one. */
async function projectGoal(api, projectId) {
  try {
    return String((await projectDetails(api, projectId)).description ?? "").split("\n")[0].trim();
  } catch {
    return "";
  }
}

/**
 * The dependency tree: requirements → deliverables (with milestones) → task counts. Built from four plain lists the
 * way the app draws its Dependencies view; a deliverable serving several requirements appears under each.
 */
export function dependencyTree({ requirements, deliverables, milestones, tasks }, { open = false, requirementId } = {}) {
  const counts = {};
  for (const t of tasks) {
    if (!t.deliverable_id) continue;
    const c = (counts[t.deliverable_id] ??= { done: 0, total: 0 });
    c.total += 1;
    if (t.status === "completed") c.done += 1;
  }
  const msFor = {};
  for (const m of milestones) {
    if (m.status === "cancelled") continue;
    for (const id of m.deliverable_ids ?? []) (msFor[id] ??= []).push({ id: m.id, name: nameOf(m), target_date: m.target_date ?? null, status: m.status });
  }
  const shown = deliverables.filter((d) => d.status !== "cancelled" && !(open && d.status === "completed"));
  const node = (d) => ({
    id: d.id, title: nameOf(d), status: d.status, due_date: d.due_date ?? null, progress_note: d.progress_note ?? null,
    milestones: msFor[d.id] ?? [], tasks: counts[d.id] ?? { done: 0, total: 0 },
  });
  const reqs = orderRequirements(requirements.filter((r) => r.status !== "withdrawn"))
    .filter((r) => !requirementId || r.id === requirementId)
    .filter((r) => !(open && r.status === "done"));
  const tree = reqs.map((r) => ({
    id: r.id, title: nameOf(r), status: r.status ?? "proposed", met_at: r.met_at ?? null,
    deliverables: shown.filter((d) => (d.requirement_ids ?? []).includes(r.id)).map(node),
  }));
  // tied to a requirement that still stands: a deliverable whose requirements are all withdrawn goes under "not tied
  // to a requirement" rather than nowhere. One that serves a met requirement is left out with --open, like it.
  const shownReqs = requirements.filter((r) => r.status !== "withdrawn");
  const linked = new Set(shownReqs.flatMap((r) => shown.filter((d) => (d.requirement_ids ?? []).includes(r.id)).map((d) => d.id)));
  const unlinked = requirementId ? [] : shown.filter((d) => !linked.has(d.id)).map(node);
  return { requirements: tree, unlinked_deliverables: unlinked };
}

function depsDeliverableLine(d, seen, last) {
  const branch = last ? "└─" : "├─";
  const icon = DEL_ICON[d.status] ?? "○";
  if (seen.has(d.id)) return line(`    ${ui.dim(branch)} ${icon} ${d.title}  ${ui.dim("(above)")}`);
  seen.add(d.id);
  const ms = d.milestones.map((m) => `${m.name}${m.target_date ? ` ${fmtDate(m.target_date)}` : ""}`);
  const tail = [status(d.status), d.due_date ? `due ${fmtDate(d.due_date)}` : null, d.tasks.total ? `${d.tasks.done}/${d.tasks.total} tasks` : "no tasks", ms.length ? `→ ${ms.join(", ")}` : null]
    .filter(Boolean).join(" · ");
  const waiting = d.blocked_by?.length ? `waits on ${d.blocked_by.map((x) => x.title ?? "a deliverable not in the plan").join(", ")}` : "";
  line(`    ${ui.dim(branch)} ${d.blocked_by?.length ? "!" : icon} ${d.title}  ${d.status === "blocked" ? ui.warn(tail) : ui.dim(tail)}${waiting ? `  ${ui.warn(waiting)}` : ""}`);
}

/** The deliverables each shown deliverable waits on, at most one relations call each, a few at a time. */
async function waitsOnFor(api, projectId, ids, all) {
  const out = {};
  const queue = [...ids];
  const worker = async () => {
    for (let id; (id = queue.shift()); ) {
      const d = all.find((x) => x.id === id) ?? { id };
      out[id] = (await deliverableLinks(api, projectId, d, all)).waits_on;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

export async function runDeps(args) {
  const { values } = parseArgs({
    args,
    options: { requirement: { type: "string" }, open: { type: "boolean" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(DEPS_HELP), 0;
  const { api, project } = await context(values);
  const [requirements, deliverables, milestones, tasks, goal] = await Promise.all([
    planList(api, project.id, "requirements"),
    planList(api, project.id, "deliverables"),
    planList(api, project.id, "milestones"),
    taskPages(api, project.id, { status: LIVE_TASKS }),
    projectGoal(api, project.id),
  ]);
  // numbered as ferris requirement numbers them (withdrawn ones keep their number), so N is the same in both
  const ordered = orderRequirements(requirements);
  const picked = values.requirement === undefined ? undefined : pickItem(ordered, values.requirement, "requirement");
  if (picked?.status === "withdrawn") throw new CliError(`"${nameOf(picked)}" is withdrawn, so it is not in the dependencies; ferris requirement ${arg(nameOf(picked))} shows it`);
  const requirementId = picked?.id;
  const tree = dependencyTree({ requirements, deliverables, milestones, tasks }, { open: values.open, requirementId });

  // a deliverable waiting on another that is not complete is blocked by it, whatever its own status says
  const nodes = [...tree.requirements.flatMap((r) => r.deliverables), ...tree.unlinked_deliverables];
  const waits = await waitsOnFor(api, project.id, [...new Set(nodes.map((d) => d.id))], deliverables);
  for (const d of nodes) {
    d.waits_on = waits[d.id] ?? [];
    d.blocked_by = d.waits_on.filter((x) => x.status !== "completed" && x.status !== "cancelled");
  }

  const gap = tree.requirements.find((r) => r.status !== "done" && !r.deliverables.length);
  const stuck = nodes.find((d) => d.blocked_by.length || d.status === "blocked");
  const openD = nodes.find((d) => d.status !== "completed");
  const ms = openD?.milestones.find((m) => m.status !== "met");
  const next = [
    gap ? step(cmd("requirement", arg(gap.title)), "no deliverable meets it yet") : null,
    stuck ? step(cmd("deliverable", arg(stuck.title)), stuck.blocked_by.length ? `waits on ${stuck.blocked_by[0].title ?? "another deliverable"}` : "blocked: what is left on it") : null,
    ms ? step(cmd("milestone", arg(ms.name)), "what is left for that date") : openD ? step(cmd("deliverable", arg(openD.title)), "what is left on it") : null,
  ];
  if (values.json) return printJson({ project: { ...project, goal: goal || null }, ...tree }, next);

  line("");
  line(`  ${ui.bold(project.name)} ${ui.dim("· dependencies")}`);
  if (goal) line(`  ${ui.dim("Goal:")} ${goal.length > 140 ? `${goal.slice(0, 139)}…` : goal}`);
  const seen = new Set();
  if (!tree.requirements.length && !tree.unlinked_deliverables.length) {
    line("");
    info(values.open ? "Nothing open" : `${project.name} has no requirements or deliverables yet`);
  }
  for (const r of tree.requirements) {
    line("");
    const n = ordered.findIndex((x) => x.id === r.id) + 1;
    line(`  ${REQ_ICON[r.status] ?? "○"} ${ui.dim(String(n).padStart(2))}  ${r.title}  ${ui.dim(r.status === "done" && r.met_at ? `met ${fmtDate(r.met_at)}` : status(r.status))}`);
    if (!r.deliverables.length) line(`    ${ui.dim("└─ no deliverable meets it yet")}`);
    r.deliverables.forEach((d, i) => depsDeliverableLine(d, seen, i === r.deliverables.length - 1));
  }
  if (tree.unlinked_deliverables.length) {
    line("");
    line(`  ${ui.dim("Not tied to a requirement")}`);
    tree.unlinked_deliverables.forEach((d, i) => depsDeliverableLine(d, seen, i === tree.unlinked_deliverables.length - 1));
  }
  line("");
  printNext(next);
  return 0;
}
