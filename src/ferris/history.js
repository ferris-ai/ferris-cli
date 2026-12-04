// What a task waits on and what it blocks (ferris task T-n --blockers), a task's change history (--history) and the
// plan's change history across the project (ferris changes). Task changes stay per task on purpose: the project-wide
// view of task changes is the person's own (ferris updates).
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { info, line, ui } from "../ui.js";
import { listOf, rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { planList } from "./plan.js";
import { projectFor } from "./task.js";
import { readLink } from "./workspace.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { fmtDate, isDay, localDay, statusText, wrap } from "./format.js";

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** --since: YYYY-MM-DD, a weekday (the last one, today included), today, yesterday or a number of days (7d) →
 * YYYY-MM-DD. */
export function sinceArg(v, now = new Date()) {
  if (v === undefined) return undefined;
  const s = String(v).trim().toLowerCase();
  if (isDay(s)) return s;
  const back = (days) => localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days));
  if (s === "today") return back(0);
  if (s === "yesterday") return back(1);
  const n = s.match(/^(\d{1,3})\s*d(ays?)?$/);
  if (n) return back(Number(n[1]));
  const wd = WEEKDAYS.findIndex((w) => w === s || (s.length >= 3 && w.startsWith(s)));
  if (wd >= 0) return back((now.getDay() - wd + 7) % 7);
  throw new CliError("--since takes a date like 2026-12-01, a weekday like monday, or a number of days like 7d");
}

/**
 * The other side of each relation of one item, split by what it means for that item. "blocks" reads source blocks
 * target; "is_blocked_by" reads source waits on target; anything else (relates_to, duplicates, ...) is just related.
 */
export function relationSides(relations, id, src = "source_task_id", tgt = "target_task_id") {
  const waitsOn = [];
  const blocks = [];
  const related = [];
  for (const r of relations) {
    const type = String(r.relation_type ?? "").toLowerCase();
    const isSource = r[src] === id;
    if (!isSource && r[tgt] !== id) continue;
    const other = isSource ? r[tgt] : r[src];
    if (!other || other === id) continue;
    if (type === "blocks") (isSource ? blocks : waitsOn).push(other);
    else if (type === "is_blocked_by" || type === "blocked_by") (isSource ? waitsOn : blocks).push(other);
    else related.push({ id: other, type: type.replace(/_/g, " ") || "related" });
  }
  const uniq = (xs) => [...new Set(xs)];
  return { waitsOn: uniq(waitsOn), blocks: uniq(blocks), related };
}

/** The server compares since with timestamps: send the start of that local day, not a bare date it reads as UTC. */
const sinceQuery = (since) => (since ? new Date(`${since}T00:00:00`).toISOString() : undefined);

export async function taskRelations(api, projectId, taskId) {
  return listOf(await rest(api, `/projects/${projectId}/tasks/${taskId}/relations`), "relations");
}

/** id → task, from the tasks already read, then one task read for each id not among them. */
export function taskResolver(api, projectId, known = []) {
  // the promise is kept, so ids asked for at the same time are read once
  const byId = new Map(known.map((t) => [t.id, Promise.resolve(t)]));
  return async (id) => {
    if (!byId.has(id)) byId.set(id, rest(api, `/projects/${projectId}/tasks/${id}`).then((t) => t?.task ?? t, () => null));
    return (await byId.get(id)) ?? null;
  };
}

/** actor id → display name. Empty when the list can't be read: names are a nicety, not worth failing over. */
export async function actorNames(api, projectId) {
  try {
    const actors = listOf(await rest(api, `/projects/${projectId}/actors`), "actors");
    return new Map(actors.map((a) => [a.actor_id, a.display_name ?? a.name ?? a.actor_id]));
  } catch {
    return new Map();
  }
}

/** ferris task T-n --blockers */
export async function printBlockers(api, project, id, ref, { json } = {}) {
  // only the related tasks are read, each once
  const relations = await taskRelations(api, project.id, id);
  const resolve = taskResolver(api, project.id);
  const sides = relationSides(relations, id);
  const view = async (tid) => {
    const t = await resolve(tid);
    return { id: tid, task_number: t?.task_number ?? null, title: t?.title ?? null, status: t?.status ?? null };
  };
  const out = {
    waits_on: await Promise.all(sides.waitsOn.map(view)),
    blocks: await Promise.all(sides.blocks.map(view)),
    related: await Promise.all(sides.related.map(async (r) => ({ ...(await view(r.id)), relation: r.type }))),
  };
  const next = [
    ...out.waits_on.filter((t) => t.status !== "completed" && t.task_number).map((t) => step(cmd("task", `T-${t.task_number}`), `what ${ref} waits on`)),
    ...out.blocks.filter((t) => t.task_number).slice(0, 1).map((t) => step(cmd("task", `T-${t.task_number}`), `waits on ${ref}`)),
    step(cmd("task", ref), "the task itself"),
  ];
  if (json) return printJson({ task: ref, task_id: id, ...out, relations }, next);
  const row = (t, extra = "") => line(`    ${ui.dim(`T-${t.task_number ?? "?"}`.padEnd(7))} ${t.title ?? ui.dim("(not found)")}  ${ui.dim([statusText(t.status), extra].filter(Boolean).join(" · "))}`);
  line("");
  line(`  ${ui.bold(ref)} ${ui.dim("· what it waits on and what it blocks")}`);
  line("");
  line(`  ${ui.bold("Waits on")} ${ui.dim(String(out.waits_on.length))}`);
  if (!out.waits_on.length) info("Nothing");
  for (const t of out.waits_on) row(t, t.status === "completed" ? "done" : "");
  line("");
  line(`  ${ui.bold("Blocks")} ${ui.dim(String(out.blocks.length))}`);
  if (!out.blocks.length) info("Nothing");
  for (const t of out.blocks) row(t);
  if (out.related.length) {
    line("");
    line(`  ${ui.bold("Related")}`);
    for (const t of out.related) row(t, t.relation);
  }
  line("");
  printNext(next);
  return 0;
}

/** A changed value, on one line and short. */
export function fmtValue(v, max = 60) {
  if (v === null || v === undefined || v === "") return "(none)";
  const s = (typeof v === "object" ? JSON.stringify(v) : String(v)).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function fmtWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? "");
  return `${fmtDate(localDay(d))} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const fieldName = (f, kind) => (kind === "project" && f === "description" ? "goal" : String(f ?? "").replace(/_/g, " "));
const valueOf = (f, v) => (/status|priority|commitment/.test(f ?? "") && typeof v === "string" ? v.replace(/_/g, " ") : v);

/** A value as people read it: an id of a known item or person becomes its name. */
const named = (v, names) => (typeof v === "string" && names?.has(v) ? names.get(v) : v);

const LONG = 60;
const isLong = (v) => typeof v === "string" && v.replace(/\s+/g, " ").trim().length > LONG;

function changeLine(c, who, what, names) {
  const f = c.field_name;
  const [before, after] = [c.old_value, c.new_value].map((v) => valueOf(f, named(v, names)));
  // a date field's value as the rest of the output writes dates
  const show = (v) => (/date$/.test(f ?? "") && typeof v === "string" && isDay(v.slice(0, 10)) ? fmtDate(v) : fmtValue(v));
  const head = `  ${ui.dim(fmtWhen(c.created_at).padEnd(13))} ${who ?? "someone"} ${ui.dim("·")} ${what ? `${what}: ` : ""}${fieldName(f, c.kind)}`;
  // two long texts cut at 60 characters often look the same: show what it says now instead
  if (isLong(before) || isLong(after)) {
    line(`${head} ${after === null || after === undefined || after === "" ? "cleared" : before === null || before === undefined || before === "" ? "set" : "rewritten"}`);
    if (after !== null && after !== undefined && after !== "") line(ui.dim(wrap(fmtValue(after, 240), 17)));
    return;
  }
  line(`${head} ${ui.dim(show(before))} → ${show(after)}`);
}

/**
 * A link between two plan items is recorded on both: "deliverable D: milestone → M" and "milestone M: deliverable →
 * D". The deliverable's side is kept; the other is dropped when that row is there too.
 */
export function dropMirrors(changes) {
  const fromDeliverables = new Set(
    changes.filter((c) => c.kind === "deliverables").map((c) => `${c.field_name}|${c.deliverable_id}|${c.old_value ?? ""}|${c.new_value ?? ""}`),
  );
  return changes.filter((c) => {
    if ((c.kind !== "milestones" && c.kind !== "requirements") || c.field_name !== "deliverable") return true;
    const id = c[ITEM_KEY[c.kind]];
    const other = SINGULAR[c.kind];
    const back = (v) => (v ? id : "");
    return !fromDeliverables.has(`${other}|${c.new_value ?? c.old_value}|${back(c.old_value)}|${back(c.new_value)}`);
  });
}

/**
 * Many changes by one author in the same minute (setting up a plan links every item) read as one line each with
 * --all; otherwise as one summary per burst. Returns rows and bursts in order, newest first.
 */
export function groupBursts(changes, min = 10) {
  const out = [];
  let i = 0;
  while (i < changes.length) {
    const key = (c) => `${c.actor_id}|${String(c.created_at).slice(0, 16)}`;
    let j = i;
    while (j < changes.length && key(changes[j]) === key(changes[i])) j++;
    if (j - i >= min) out.push({ burst: changes.slice(i, j) });
    else for (const c of changes.slice(i, j)) out.push({ change: c });
    i = j;
  }
  return out;
}

function burstLine(rows, who) {
  // "12 deliverables: milestone (12), requirement (14), assignee (48)"
  const byKind = new Map();
  for (const c of rows) {
    const k = byKind.get(c.kind) ?? { items: new Set(), fields: new Map() };
    k.items.add(c.kind === "project" ? "project" : c[ITEM_KEY[c.kind]]);
    const f = fieldName(c.field_name, c.kind);
    k.fields.set(f, (k.fields.get(f) ?? 0) + 1);
    byKind.set(c.kind, k);
  }
  const parts = [...byKind].map(([kind, k]) => {
    const n = k.items.size;
    const what = kind === "project" ? "the project" : `${n} ${SINGULAR[kind]}${n === 1 ? "" : "s"}`;
    return `${what}: ${[...k.fields].map(([f, m]) => `${f} (${m})`).join(", ")}`;
  });
  line(`  ${ui.dim(fmtWhen(rows[0].created_at).padEnd(13))} ${(who ?? "someone").padEnd(14)} ${rows.length} changes · ${parts.join(" · ")}`);
}

/** ferris task T-n --history [--since] */
export async function printTaskHistory(api, project, id, ref, { since, json } = {}) {
  const [body, names] = await Promise.all([
    rest(api, `/projects/${project.id}/tasks/${id}/changes`, { query: { since: sinceQuery(since), limit: 200 } }),
    actorNames(api, project.id),
  ]);
  const changes = listOf(body, "changes").map((c) => ({ ...c, actor_name: names.get(c.actor_id) ?? null }));
  const next = [step(cmd("task", ref), "the task as it is now"), step(cmd("task", ref, "--blockers"), "what it waits on")];
  if (json) return printJson({ task: ref, task_id: id, since: since ?? null, changes }, next);
  line("");
  line(`  ${ui.bold(ref)} ${ui.dim(`· changes${since ? ` since ${fmtDate(since)}` : ""}, newest first`)}`);
  line("");
  if (!changes.length) info(since ? "No changes in that time" : "No changes recorded");
  for (const c of changes) changeLine(c, c.actor_name, undefined, names);
  // A full page means more may exist: the server sends no total.
  if (changes.length >= 200) info("More changes may exist; narrow it with --since");
  line("");
  printNext(next);
  return 0;
}

export const CHANGES_HELP = `ferris changes [--since DATE|monday|7d] [--kind KINDS] [--all] [--project NAME] [--json]
  What changed in the plan, newest first: deliverables, milestones, requirements, workstreams and the project goal.
  Each line: when, who, the item, the field, old → new, with items and people by name. Default: the last 7 days,
  every kind. --kind takes a comma list (deliverables,milestones,requirements,workstreams,project). Many changes by
  one author in the same minute (setting up the plan) show as one summary line; --all lists each one.
  Task changes are not here: ferris updates shows what changed for you, ferris task T-n --history one task's changes.`;

export const CHANGE_KINDS = ["deliverables", "milestones", "requirements", "workstreams", "project"];
const ITEM_KEY = { deliverables: "deliverable_id", milestones: "milestone_id", requirements: "requirement_id", workstreams: "workstream_id" };
export const SINGULAR = { deliverables: "deliverable", milestones: "milestone", requirements: "requirement", workstreams: "workstream", project: "project" };

function kindsArg(v) {
  if (v === undefined) return CHANGE_KINDS;
  const out = [];
  for (const raw of String(v).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    const k = CHANGE_KINDS.find((x) => x === raw || SINGULAR[x] === raw || (raw === "goal" && x === "project"));
    if (!k) throw new CliError(`--kind takes ${CHANGE_KINDS.join(", ")}${raw === "tasks" || raw === "task" ? " (task changes: ferris task T-n --history)" : ""}`);
    if (!out.includes(k)) out.push(k);
  }
  if (!out.length) throw new CliError(`--kind takes ${CHANGE_KINDS.join(", ")}`);
  return out;
}

export async function runChanges(args) {
  const { values } = parseArgs({
    args,
    options: { since: { type: "string" }, kind: { type: "string" }, all: { type: "boolean" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(CHANGES_HELP), 0;
  const kinds = kindsArg(values.kind);
  const since = sinceArg(values.since ?? "7d");
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const [lists, names, results] = await Promise.all([
    // every kind's items, not only the asked ones: a change's value can point at another kind (deliverable → milestone)
    Promise.all(CHANGE_KINDS.filter((k) => k !== "project").map(async (k) => [k, await planList(api, project.id, k).catch(() => [])])).then(Object.fromEntries),
    actorNames(api, project.id),
    Promise.all(kinds.map(async (kind) => {
      try {
        const body = await rest(api, `/projects/${project.id}/changes/${kind}`, { query: { since: sinceQuery(since), limit: 200 } });
        return { kind, changes: listOf(body, "changes") };
      } catch (e) {
        return { kind, changes: [], error: e.message };
      }
    })),
  ]);
  const itemOf = (kind, c) => (kind === "project" ? null : (lists[kind] ?? []).find((x) => x.id === c[ITEM_KEY[kind]]));
  const itemName = (kind, c) => {
    if (kind === "project") return project.name;
    const it = itemOf(kind, c);
    return it ? it.title ?? it.name ?? c[ITEM_KEY[kind]] : null;
  };
  const changes = results
    .flatMap((r) => r.changes.map((c) => ({ ...c, kind: r.kind, item_name: itemName(r.kind, c), item_status: itemOf(r.kind, c)?.status ?? null, actor_name: names.get(c.actor_id) ?? null })))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const errors = results.filter((r) => r.error).map((r) => ({ kind: r.kind, error: r.error }));
  // ids a value can hold: plan items and people (an assignee is an actor)
  const idNames = new Map(names);
  for (const items of Object.values(lists)) for (const x of items) idNames.set(x.id, x.title ?? x.name ?? x.id);
  // the items that changed most recently, each once: the command that shows each one now
  const shown = new Set();
  const next = [];
  for (const c of changes) {
    // a cancelled item can't be opened by name any more: ferris deliverable and milestone list only the others
    if (c.kind === "project" || c.kind === "workstreams" || !c.item_name || c.item_status === "cancelled" || shown.has(c.item_name)) continue;
    shown.add(c.item_name);
    next.push(step(cmd(SINGULAR[c.kind], arg(c.item_name)), `the ${SINGULAR[c.kind]} as it is now`));
  }
  if (changes.some((c) => c.kind === "project")) next.push(step(cmd("project", "goal"), "the goal as it is now"));
  next.push(step(cmd("updates"), "what changed on your tasks"));
  const allFailed = errors.length === results.length;
  if (values.json) {
    printJson({ project, since, kinds, changes, ...(errors.length ? { errors } : {}) }, next);
    if (allFailed) throw new CliError("no change history could be read; see errors");
    return 0;
  }

  line("");
  line(`  ${ui.bold(project.name)} ${ui.dim(`· plan changes since ${fmtDate(since)}, newest first`)}`);
  line("");
  if (allFailed) {
    for (const e of errors) line(`  ${ui.warn("!")} ${SINGULAR[e.kind]} changes could not be read: ${e.error}`);
    throw new CliError("no change history could be read");
  }
  if (!changes.length) info("No plan changes in that time");
  const shownRows = dropMirrors(changes);
  let collapsed = false;
  for (const g of values.all ? shownRows.map((change) => ({ change })) : groupBursts(shownRows)) {
    if (g.burst) {
      burstLine(g.burst, g.burst[0].actor_name);
      collapsed = true;
      continue;
    }
    const c = g.change;
    const what = c.kind === "project" ? "project" : `${SINGULAR[c.kind]} ${c.item_name ? `"${c.item_name}"` : "(removed)"}`;
    changeLine(c, c.actor_name, what, idNames);
  }
  if (collapsed) info("Changes made together show as one line; --all lists each one");
  for (const e of errors) line(`  ${ui.warn("!")} ${SINGULAR[e.kind]} changes could not be read: ${e.error}`);
  if (results.some((r) => r.changes.length >= 200)) info("More changes may exist; narrow it with --since or --kind");
  line("");
  info("Task changes: ferris updates (yours), ferris task T-n --history (one task)");
  line("");
  printNext(next);
  return 0;
}
