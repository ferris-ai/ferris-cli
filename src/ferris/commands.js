// Signed-in commands: link a workspace to Ferris, see your tasks and updates, the daily brief, raw API access, and
// connecting coding agents to the Ferris MCP server. Each one is a thin view over a public Ferris tool or route.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AGENT_IDS, AGENTS, detectAgents, joinLabels, parseAgents } from "../agents.js";
import { accessToken } from "../auth/session.js";
import { CliError, findStateHome, projectsDir, tilde, workspaceRoot } from "../paths.js";
import { runAsync } from "../python.js";
import { choose, confirm, info, line, ok, spin, ui, warn } from "../ui.js";
import { callTool, listOf, resolveApi, rest } from "./client.js";
import { byFolderMatch, indexWorkspace, linkedWorkspaces, markBriefOpened, myActor, updateBriefScope, orgProjects, readCache, readLink, removeLink, signedIn, writeCache, writeLink } from "./workspace.js";

const OPEN = ["backlog", "pending", "in_progress", "review", "blocked"];

/** The signed-in session for --api (or the default API), or a clear error. */
export function needSignIn(flag) {
  const api = resolveApi(flag);
  const s = signedIn(api);
  if (!s) throw new CliError(`not signed in to ${api} · run ferris login`);
  return s;
}

export const match = (items, q, name = (x) => x.name) => {
  const n = String(q).toLowerCase();
  return items.find((x) => x.id === q) ?? items.find((x) => name(x).toLowerCase() === n) ??
    (() => {
      const hits = items.filter((x) => name(x).toLowerCase().includes(n));
      return hits.length === 1 ? hits[0] : null;
    })();
};

async function pickOrg(api, flag, { interactive }) {
  const orgs = listOf(await rest(api, "/organizations"), "organizations");
  if (!orgs.length) throw new CliError("your Ferris account has no organizations yet");
  if (flag) {
    const o = match(orgs, flag);
    if (!o) throw new CliError(`no organization matches "${flag}" (${orgs.map((x) => x.name).join(", ")})`);
    return o;
  }
  if (orgs.length === 1) return orgs[0];
  const last = readLink()?.organization_id;
  if (!interactive) throw new CliError(`you are in ${orgs.length} organizations; pass --org <name or id>`);
  const ranked = byFolderMatch(orgs, path.basename(workspaceRoot()));
  const start = Math.max(0, ranked.findIndex((o) => o.id === last || (o._match && !last)));
  return choose("Which organization?", ranked.map((o) => ({ label: o.name, value: o, hint: o.role ?? "" })), { fallback: start });
}

// ---- ferris link / unlink

export const LINK_HELP = `ferris link [--org NAME|ID] [--project NAME|ID | --org-only] [--api URL]
  Link this workspace (the folder you open in your agent) to a Ferris organization and, optionally, one of its
  projects. With one organization it is chosen for you. Writes .ferris/link.json (ids and names only). Warns when
  another folder is already linked to the same project.
ferris link --local LOCAL-PROJECT [--org O] --project P
  Link one local project-state project to its own Ferris project, for a workspace that holds several. It takes
  precedence over the workspace's link for that project's sync, deliverable map and session-start check.
ferris link map [local-project] [--yes] [--json]
  Match a local project's deliverables to its Ferris project's epics, so the session-start check can tell you when
  the two disagree. Shows the pairs; --yes saves them.
ferris link list                 every workspace you have linked, and to what
ferris unlink [--local LOCAL-PROJECT]   remove the workspace's link (or one local project's)`;

export async function runLink(args) {
  if (args[0] === "map") return runLinkMap(args.slice(1));
  if (args[0] === "list") return runLinkList(args.slice(1));
  const { values } = parseArgs({
    args,
    options: { org: { type: "string" }, project: { type: "string" }, "org-only": { type: "boolean" }, local: { type: "string" }, api: { type: "string" }, yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(LINK_HELP), 0;
  if (values.local) return runLinkLocal(values);
  const { api, cred } = needSignIn(values.api);
  const interactive = ui.interactive && !values.yes;
  line("");
  const org = await pickOrg(api, values.org, { interactive });
  ok(`Organization: ${ui.bold(org.name)}`);
  let project = null;
  if (!values["org-only"]) {
    const projects = await spin("Loading projects", () => orgProjects(api, org.id), { done: null });
    if (values.project) {
      project = match(projects, values.project);
      if (!project) throw new CliError(`no project in ${org.name} matches "${values.project}"`);
    } else if (projects.length && interactive) {
      const ranked = byFolderMatch(projects, path.basename(workspaceRoot()));
      const opts = [
        ...ranked.map((p) => ({ label: p.name, value: p, hint: p.account_name ?? "" })),
        { label: "No specific project", value: null, hint: "the whole organization" },
      ];
      project = await choose(`Link ${path.basename(workspaceRoot())} to which project?`, opts, { fallback: ranked[0]?._match ? 0 : opts.length - 1 });
    }
  }
  const link = {
    api,
    organization_id: org.id,
    organization_name: org.name,
    ...(project ? { project_id: project.id, project_name: project.name } : {}),
    linked_at: new Date().toISOString(),
    linked_by: cred.email ?? cred.user_id,
  };
  const root = workspaceRoot();
  if (project) {
    const elsewhere = Object.entries(linkedWorkspaces()).filter(([r, w]) => w.project_id === project.id && r !== root && r !== path.dirname(findStateHome() ?? ""));
    for (const [r] of elsewhere) warn(`${tilde(r)} is also linked to ${project.name}`);
  }
  const p = writeLink(link);
  indexWorkspace(path.dirname(path.dirname(p)), link); // the workspace folder, not .ferris
  ok(`Linked this workspace to ${ui.bold(project ? `${project.name}` : org.name)}${project ? ui.dim(` · ${org.name}`) : ui.dim(" (whole organization)")}`);
  info(`Saved in ${tilde(p)}`);
  const locals = localProjects();
  if (project && locals.length) {
    line("");
    info(`Match a local project's deliverables to ${project.name}'s epics: ${ui.accent(`ferris link map ${locals[0]}`)}`);
  }
  line("");
  return 0;
}

export function runUnlink(args = []) {
  const { values } = parseArgs({ args, options: { local: { type: "string" } } });
  if (values.local) {
    const m = readMap(values.local);
    if (!m?.ferris_project_id || !m.linked_locally) {
      info(`${values.local} has no link of its own; it follows the workspace's link`);
      return 0;
    }
    writeMap(values.local, {}); // the pairs and sent files belonged to that project
    ok(`${values.local} now follows the workspace's link`);
    return 0;
  }
  const home = findStateHome();
  if (!removeLink()) {
    info("This workspace is not linked to Ferris");
    return 0;
  }
  if (home) indexWorkspace(path.dirname(home), null);
  ok("Unlinked this workspace from Ferris");
  return 0;
}

async function runLinkLocal(values) {
  const slug = values.local;
  if (!localProjects().includes(slug)) throw new CliError(`no local project "${slug}" (${localProjects().join(", ") || "none"})`);
  const ws = readLink();
  const { api } = needSignIn(values.api ?? ws?.api);
  if (!values.project) throw new CliError("pass --project NAME|ID: the Ferris project this local project belongs to");
  const org = values.org ? await pickOrg(api, values.org, { interactive: false }) : ws?.organization_id ? { id: ws.organization_id, name: ws.organization_name } : await pickOrg(api, null, { interactive: ui.interactive && !values.yes });
  const projects = await orgProjects(api, org.id);
  const project = match(projects, values.project);
  if (!project) throw new CliError(`no project in ${org.name} matches "${values.project}"`);
  const before = readMap(slug) ?? {};
  // a different project: the deliverable pairs and the record of sent files belonged to the old one
  const keep = before.ferris_project_id === project.id ? before : {};
  writeMap(slug, { ...keep, ferris_project_id: project.id, ferris_project_name: project.name, organization_id: org.id, organization_name: org.name, linked_locally: true });
  line("");
  if (!ws) {
    // the session start reads the workspace's link for the organization; a workspace that only has local links
    // gets an organization-only one
    const p = writeLink({ api, organization_id: org.id, organization_name: org.name, linked_at: new Date().toISOString(), linked_by: needSignIn(api).cred.email });
    indexWorkspace(path.dirname(path.dirname(p)), readLink());
    info(`Linked this workspace to ${org.name} (whole organization)`);
  }
  ok(`Linked local project ${ui.bold(slug)} to ${ui.bold(project.name)} ${ui.dim(`· ${org.name}`)}`);
  if (!keep.map?.length) info(`Match its deliverables: ${ui.accent(`ferris link map ${slug}`)}`);
  line("");
  return 0;
}

function runLinkList(args) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" } } });
  const idx = linkedWorkspaces();
  if (values.json) return line(JSON.stringify(idx, null, 1)), 0;
  line("");
  const rows = Object.entries(idx);
  if (!rows.length) info(`No linked workspaces · ${ui.accent("ferris link")} in a workspace`);
  for (const [root, w] of rows.sort()) line(`  ${ui.bold(tilde(root))}  ${w.project_name ?? ui.dim("(whole organization)")} ${ui.dim(`· ${w.organization_name}`)}`);
  line("");
  return 0;
}

// ---- deliverable map (local project-state <-> Ferris epics)

function localProjects() {
  try {
    const d = projectsDir();
    return fs.readdirSync(d).filter((n) => fs.existsSync(path.join(d, n, "config.json")));
  } catch {
    return [];
  }
}

/** The newest snapshot's deliverables of a local project: [{id, title, status}]. */
export function localDeliverables(slug) {
  const dir = path.join(projectsDir(), slug, "snapshots");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^B\d+\.snapshot\.json$/.test(f));
  } catch {}
  if (!files.length) return [];
  files.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const snap = JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), "utf8"));
  return Object.entries(snap.objects || {})
    .filter(([, o]) => o.object_type === "deliverable" && !o.retired)
    .map(([id, o]) => ({ id, title: o.title, status: o.status, as_of: snap.as_of }));
}

const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
function similarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

/** Greedy one-to-one pairs of deliverables and epics by title overlap, best first. */
export function proposeMap(deliverables, epics, min = 0.5) {
  const pairs = [];
  for (const d of deliverables) for (const e of epics) pairs.push({ d, e, s: similarity(d.title, e.title) });
  pairs.sort((x, y) => y.s - x.s);
  const usedD = new Set();
  const usedE = new Set();
  const out = [];
  for (const p of pairs) {
    if (p.s < min || usedD.has(p.d.id) || usedE.has(p.e.id)) continue;
    usedD.add(p.d.id);
    usedE.add(p.e.id);
    out.push({ deliverable: p.d.id, deliverable_title: p.d.title, epic_id: p.e.id, epic_title: p.e.title, score: Math.round(p.s * 100) / 100 });
  }
  return out;
}

// A local project's own file (.ferris/projects/<slug>/link.json): its Ferris project when linked on its own
// (`link --local`), the deliverable pairs (`link map`) and the files sent (`sync`).
const mapPath = (slug) => path.join(projectsDir(), slug, "link.json");

export function readMap(slug) {
  try {
    return JSON.parse(fs.readFileSync(mapPath(slug), "utf8"));
  } catch {
    return null;
  }
}

function writeMap(slug, obj) {
  fs.writeFileSync(mapPath(slug), JSON.stringify(obj, null, 1) + "\n");
}

/** The Ferris project a local project belongs to: its own link, else the workspace's. {id, name} or null. */
export function projectOf(slug, link = readLink()) {
  const m = readMap(slug);
  if (m?.linked_locally && m.ferris_project_id) return { id: m.ferris_project_id, name: m.ferris_project_name };
  return link?.project_id ? { id: link.project_id, name: link.project_name } : null;
}

async function runLinkMap(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean", short: "y" }, json: { type: "boolean" }, api: { type: "string" } } });
  const link = readLink();
  const locals = localProjects();
  const slug = positionals[0] ?? (locals.length === 1 ? locals[0] : null);
  if (!slug) throw new CliError(locals.length ? `name the local project: ${locals.join(", ")}` : "no local project-state project in this workspace");
  if (!locals.includes(slug)) throw new CliError(`no local project "${slug}" (${locals.join(", ") || "none"})`);
  const project = projectOf(slug, link);
  if (!project) throw new CliError(`link ${slug} to a Ferris project first: ferris link (or ferris link --local ${slug} --project NAME)`);
  const { api } = needSignIn(values.api ?? link?.api);
  const deliverables = localDeliverables(slug);
  if (!deliverables.length) throw new CliError(`${slug} has no deliverables yet (process a batch first)`);
  const epics = listOf(await rest(api, `/projects/${project.id}/epics`), "epics");
  const pairs = proposeMap(deliverables, epics);
  const result = { local_project: slug, ferris_project: project.name, pairs, unmatched: deliverables.filter((d) => !pairs.some((p) => p.deliverable === d.id)).map((d) => d.id) };
  if (values.json) line(JSON.stringify(result, null, 1));
  else {
    line("");
    line(`  ${ui.bold(slug)} deliverables ↔ ${ui.bold(project.name)} epics`);
    if (!pairs.length) info("No titles match closely enough");
    for (const p of pairs) line(`    ${ui.accent(p.deliverable.padEnd(6))} ${p.deliverable_title}  ${ui.dim("↔")}  ${p.epic_title} ${ui.dim(`(${Math.round(p.score * 100)}%)`)}`);
    if (result.unmatched.length) info(`Not matched: ${result.unmatched.join(", ")}`);
    line("");
  }
  // nothing matched: keep the pairs saved before rather than replace them with none
  const save = pairs.length && (values.yes || (ui.interactive && (await confirm("Save these pairs?"))));
  if (save) {
    const before = readMap(slug) ?? {};
    const keep = before.ferris_project_id === project.id ? before : {}; // sent files belonged to another project
    writeMap(slug, { ...keep, ferris_project_id: project.id, ferris_project_name: project.name, map: pairs, mapped_at: new Date().toISOString() });
    if (!values.json) ok(`Saved ${pairs.length} pair${pairs.length === 1 ? "" : "s"} for ${slug}`);
  }
  return 0;
}

// Status ladders, local deliverable vs Ferris epic, for the "they disagree" check.
const LOCAL_RANK = { not_started: 0, in_progress: 1, delivered: 2, reported_accepted: 2, accepted: 3 };
const FERRIS_RANK = { backlog: 0, pending: 0, in_progress: 1, blocked: 1, review: 2, completed: 3, cancelled: -1 };

/** Mapped pairs whose statuses clearly disagree. */
export function disagreements(slug, epicsById) {
  const m = readMap(slug);
  if (!m?.map?.length) return [];
  const local = Object.fromEntries(localDeliverables(slug).map((d) => [d.id, d]));
  const out = [];
  for (const p of m.map) {
    const d = local[p.deliverable];
    const e = epicsById[p.epic_id];
    if (!d || !e) continue;
    const a = LOCAL_RANK[d.status];
    const b = FERRIS_RANK[e.status];
    if (a === undefined || b === undefined) continue;
    if (b === -1 || (a === 3) !== (b === 3) || Math.abs(a - b) >= 2) {
      out.push({ deliverable: d.id, title: d.title, local: d.status, as_of: d.as_of, epic_id: e.id, epic_title: e.title, ferris: e.status });
    }
  }
  return out;
}

// ---- ferris status

export function connectedAgents(api) {
  const url = `${api}/ferris/mcp`;
  const read = (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return "";
    }
  };
  const out = {};
  const claude = read(path.join(os.homedir(), ".claude.json")) + (process.env.CLAUDE_CONFIG_DIR ? read(path.join(AGENTS.claude.configDir(), ".claude.json")) : "") + read(path.join(AGENTS.claude.configDir(), "plugins", "installed_plugins.json"));
  // the ferris@ferris plugin points at production only
  out.claude = claude.includes(url) || (serverName(api) === "ferris" && /"ferris@ferris"/.test(claude));
  out.codex = read(path.join(AGENTS.codex.configDir(), "config.toml")).includes(url);
  out.cursor = read(path.join(AGENTS.cursor.configDir(), "mcp.json")).includes(url);
  return out;
}

export async function runStatus(args) {
  const { values } = parseArgs({ args, options: { json: { type: "boolean" }, all: { type: "boolean" }, api: { type: "string" } } });
  if (values.all) return runLinkList(values.json ? ["--json"] : []);
  const link = readLink();
  const api = resolveApi(values.api ?? link?.api);
  const s = signedIn(api);
  const agents = connectedAgents(api);
  const home = findStateHome();
  const data = {
    workspace: home ? path.dirname(home) : workspaceRoot(),
    ferris_folder: home,
    api,
    signed_in: Boolean(s),
    email: s?.cred.email ?? null,
    link: link ?? null,
    agents_connected: agents,
    local_projects: home ? localProjects() : [],
  };
  if (values.json) return line(JSON.stringify(data, null, 1)), 0;
  line("");
  line(`  ${ui.accent("●")} ${ui.bold("ferris status")}  ${ui.dim(tilde(data.workspace))}`);
  line("");
  if (s) ok(`Signed in as ${s.cred.email ?? s.cred.user_id} ${ui.dim(`· ${api}`)}`);
  else info(`Not signed in ${ui.dim("· ferris login")}`);
  if (link) ok(`Linked to ${ui.bold(link.project_name ?? link.organization_name)}${link.project_name ? ui.dim(` · ${link.organization_name}`) : ui.dim(" (whole organization)")}`);
  else info(`Not linked ${ui.dim("· ferris link")}`);
  for (const id of AGENT_IDS) {
    if (agents[id]) ok(`${AGENTS[id].label} connected to Ferris`);
    else info(`${AGENTS[id].label} not connected ${ui.dim(`· ferris connect --agent ${id}`)}`);
  }
  for (const slug of data.local_projects) {
    const own = readMap(slug)?.linked_locally;
    const pr = projectOf(slug, link);
    info(`Local project ${ui.bold(slug)} ${pr ? `→ ${pr.name}${own ? ui.dim(" (its own link)") : ""}` : ui.dim("not linked to a Ferris project")}`);
  }
  line("");
  return 0;
}

// ---- ferris tasks

export const TASKS_HELP = `ferris tasks [--mine] [--assigned|--mentions|--created] [--status S]... [--priority P]
             [--project NAME|ID | --all] [--json]
  Tasks from Ferris. Default: the linked project's open tasks. --mine: yours (assigned, mentioning you, or created
  by you) like the Inbox; --all: every project in the linked organization. Not covered yet: tasks for your assistant,
  workers you sponsor, and the Inbox's "Active" filter (it needs dependency data the public API does not return).`;

async function tasksFor(api, project, userId, { mine, kinds, status, unknown }) {
  const statuses = status?.length ? status : OPEN;
  const all = [];
  for (let offset = 0; offset < 2000; offset += 200) {
    const page = listOf(await rest(api, `/projects/${project.id}/tasks`, { query: { status: statuses, limit: 200, offset } }), "tasks");
    all.push(...page);
    if (page.length < 200) break; // the task list has no has_more: a short page is the last one
  }
  if (!mine) return all.map((t) => ({ ...t, project_name: project.name, why: [] }));
  const me = await myActor(api, project.id, userId);
  if (!me) {
    unknown?.push(project.name);
    return [];
  }
  const mentioned = kinds.mentions
    ? new Set(listOf(await rest(api, `/projects/${project.id}/tasks`, { query: { status: statuses, mentioned_actor_id: me, limit: 200 } }), "tasks").map((t) => t.id))
    : new Set();
  const out = [];
  for (const t of all) {
    const why = [];
    if (kinds.assigned && (t.assignees || []).some((a) => a.actor_id === me)) why.push("assigned");
    if (kinds.mentions && mentioned.has(t.id)) why.push("mentioned");
    if (kinds.created && t.created_by_actor_id === me) why.push("created");
    if (why.length) out.push({ ...t, project_name: project.name, why });
  }
  return out;
}

const PRIORITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const fmtDate = (d) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "");

export async function runTasks(args) {
  const { values } = parseArgs({
    args,
    options: {
      mine: { type: "boolean" }, assigned: { type: "boolean" }, mentions: { type: "boolean" }, created: { type: "boolean" },
      status: { type: "string", multiple: true }, priority: { type: "string" }, project: { type: "string" }, all: { type: "boolean" },
      json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(TASKS_HELP), 0;
  const link = readLink();
  const { api, cred } = needSignIn(values.api ?? link?.api);
  const any = values.assigned || values.mentions || values.created;
  const mine = Boolean(values.mine || any);
  const kinds = any ? { assigned: values.assigned, mentions: values.mentions, created: values.created } : { assigned: true, mentions: true, created: true };
  let projects;
  if (values.project) {
    const all = await orgProjects(api, link?.organization_id);
    const p = match(all, values.project);
    if (!p) throw new CliError(`no project matches "${values.project}"`);
    projects = [p];
  } else if (link?.project_id && !values.all) {
    projects = [{ id: link.project_id, name: link.project_name }];
  } else {
    if (!link?.organization_id) throw new CliError("link this workspace first (ferris link), or pass --project");
    projects = await orgProjects(api, link.organization_id);
  }
  const unknown = [];
  const results = await spin(`Reading tasks from ${projects.length} project${projects.length === 1 ? "" : "s"}`, async ({ update }) => {
    const out = [];
    let done = 0;
    const queue = [...projects];
    const worker = async () => {
      for (let p; (p = queue.shift()); ) {
        out.push(...(await tasksFor(api, p, cred.user_id, { mine, kinds, status: values.status, unknown })));
        update(`Reading tasks (${++done}/${projects.length})`);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }, { done: null });
  let tasks = results.filter((t) => !values.priority || t.priority === values.priority);
  tasks.sort((a, b) => (a.project_name || "").localeCompare(b.project_name || "") || (PRIORITY_ORDER[a.priority] ?? 9) - (PRIORITY_ORDER[b.priority] ?? 9) || String(a.due_date || "9").localeCompare(String(b.due_date || "9")));
  // across the organization, not being in some projects is normal; for one project it is worth saying
  const notYou = projects.length === 1 || unknown.length === projects.length ? unknown : [];
  if (values.json) {
    line(JSON.stringify({ count: tasks.length, tasks: tasks.map(({ description, ...t }) => t), ...(notYou.length ? { you_not_found_in: notYou } : {}) }, null, 1));
    return 0;
  }
  line("");
  if (notYou.length) {
    warn(`Ferris could not tell which person is you in ${notYou.length === 1 ? notYou[0] : "any of these projects"}, so your tasks are not listed`);
    line("");
    return 0;
  }
  if (!tasks.length) {
    info(mine ? "Nothing open for you here" : "No open tasks");
    line("");
    return 0;
  }
  let current = null;
  for (const t of tasks) {
    if (t.project_name !== current) {
      current = t.project_name;
      line(`  ${ui.bold(String(current).toUpperCase())} ${ui.dim(String(tasks.filter((x) => x.project_name === current).length))}`);
    }
    const pr = t.priority === "critical" || t.priority === "high" ? ui.warn(t.priority) : ui.dim(t.priority || "");
    const tail = [t.status?.replace("_", " "), fmtDate(t.due_date), t.why?.join(", ")].filter(Boolean).join(" · ");
    line(`    ${ui.dim(`T-${t.task_number ?? "?"}`.padEnd(7))} ${t.title}  ${pr} ${ui.dim(tail)}`);
  }
  line("");
  return 0;
}

// ---- ferris updates

const UPDATE_ORDER = ["client_question", "mention", "unblocked", "assigned", "meeting_action_item", "comment", "updated"];

const notThere = (e) => /\((404|405)\)/.test(e?.message ?? "");

/** REST when the server has the route, else the MCP tool (older servers). */
export async function recentUpdates(api, { days = 7, projectId, orgId, limit = 50 } = {}) {
  // the route has no organization filter: across organizations, ask for its most so this one's are not crowded out
  const args = { days, limit: orgId && !projectId ? 100 : limit, ...(projectId ? { project_id: projectId } : {}) };
  const body = await rest(api, "/me/recent-updates", { query: args }).catch((e) => {
    if (notThere(e)) return callTool(api, "list_my_recent_updates", args);
    throw e;
  });
  let updates = body?.updates ?? [];
  if (orgId && !projectId) {
    const ids = new Set((await orgProjects(api, orgId)).map((p) => p.id));
    updates = updates.filter((u) => ids.has(u.project_id));
  }
  return { ...body, updates };
}

export async function runUpdates(args) {
  const { values } = parseArgs({ args, options: { days: { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" }, api: { type: "string" } } });
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  if (values.days !== undefined && !(Number(values.days) >= 1)) throw new CliError("--days takes a number of days (1-14)");
  const days = Math.min(14, Math.floor(Number(values.days ?? 7)));
  const r = await spin("Reading what changed for you", () => recentUpdates(api, { days, projectId: values.all ? null : link?.project_id, orgId: link?.organization_id }), { done: null });
  if (values.json) return line(JSON.stringify(r, null, 1)), 0;
  line("");
  if (!r.updates.length) {
    info(`Nothing new for you in the last ${days} day${days === 1 ? "" : "s"}`);
    line("");
    return 0;
  }
  const sorted = [...r.updates].sort((a, b) => UPDATE_ORDER.indexOf(a.type) - UPDATE_ORDER.indexOf(b.type) || String(b.date).localeCompare(String(a.date)));
  for (const u of sorted) {
    line(`  ${ui.accent((u.type || "").replace(/_/g, " ").padEnd(19))} ${ui.dim(`T-${u.task_number ?? "?"}`)} ${u.title}  ${ui.dim(`${u.project_name ?? ""} · ${fmtDate(u.date)}`)}`);
    if (u.reason) line(`  ${" ".repeat(19)} ${ui.dim(u.reason)}`);
  }
  if (r.has_more) info("More updates exist; use --days to narrow or ferris updates --json");
  line("");
  return 0;
}

// ---- ferris brief (needs the server's public brief routes)

export const BRIEF_HELP = `ferris brief [--all] [--no-prep] [--follow] [--wait SECONDS] [--json]
  Today's Ferris brief. In a workspace linked to a project: that project's part of your day (its status, your moves
  there with their place in the day, quick calls, dates), and how much your other projects hold. --all, or an
  organization-only link: the whole day, as the Inbox shows it. By default it asks Ferris to prepare it and waits up
  to --wait seconds for the sentences (300 in a terminal, 20 when an agent runs it). Preparing is always the whole
  day's, as opening the Inbox does: it fixes the day's order. If Ferris is still writing when the wait ends, it shows
  what is ready, keeps waiting in the background, and the agent's next message hears when it is done (where the
  ferris hooks are installed).
  --follow waits for a brief that is still being written (up to 15 minutes) and shows it when it is finished.
  --no-prep only reads.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export async function fetchBrief(api, orgId, { prep, projectId }) {
  const p = `/organizations/${orgId}/briefs/today`;
  const query = { timezone: tz(), ...(projectId ? { project_id: projectId } : {}) };
  try {
    return prep ? await rest(api, `${p}/prep`, { method: "POST", query }) : await rest(api, p, { query });
  } catch (e) {
    if (/\((404|405)\)/.test(e.message)) {
      const err = new CliError("this Ferris server does not offer the daily brief to the CLI yet");
      err.unsupported = true;
      throw err;
    }
    throw e;
  }
}

function printComing(cu) {
  const coming = [
    ...(cu?.meetings || []).map((m) => `${m.name ?? m.title ?? "Meeting"} ${ui.dim(m.starts_at ?? m.start ?? "")}`),
    ...(cu?.deadlines || []).map((d) => `${d.label} ${ui.dim(`${d.project_name ?? ""} · ${fmtDate(d.date)}`)}`),
  ];
  if (!coming.length) return false;
  line(`  ${ui.bold("Coming up")}`);
  for (const c of coming.slice(0, 6)) line(`    · ${c}`);
  line("");
  return true;
}

function printMoves(moves, { link, ofDay }) {
  if (!moves.length) return false;
  line(`  ${ui.bold("Your moves")}`);
  for (const m of moves) {
    const here = !ofDay && link?.project_id && m.project_id === link.project_id;
    const place = ofDay ? ui.dim(` (#${m.rank} of ${ofDay} today)`) : "";
    const where = ofDay ? ui.dim(` · T-${m.task_number ?? "?"}`) : ui.dim(` · ${m.project_name} · T-${m.task_number ?? "?"}`);
    line(`    ${ui.accent(String(m.rank ?? "·").padStart(2))} ${m.title}${where}${place}${here ? ui.ok("  ← this workspace") : ""}`);
    const why = m.fact || m.why || m.reason || m.situation;
    if (why) line(`       ${ui.dim(why)}`);
  }
  line("");
  return true;
}

function printCalls(calls, { withProject }) {
  if (!calls.length) return false;
  line(`  ${ui.bold("Quick calls")}`);
  for (const q of calls) line(`    ${ui.warn("?")} ${q.question}${ui.dim(`${withProject ? ` · ${q.project_name}` : ""} · T-${q.task_number ?? "?"}`)}${q.recommendation ? `\n       ${ui.dim(q.recommendation)}` : ""}`);
  line("");
  return true;
}

function printBrief(b, link) {
  line("");
  const project = b.project !== undefined; // a project's view of the day
  if (project) {
    const p = b.project || {};
    const status = [p.status_label, p.summary?.days_late ? `${p.summary.days_late} days late` : null].filter(Boolean).join(" · ");
    line(`  ${ui.accent("●")} ${ui.bold(p.name ?? link?.project_name ?? "This project")}${status ? `  ${ui.dim(status)}` : ""}  ${ui.dim(b.for_date ?? "")}`);
    if (p.next) line(`  ${ui.dim("Next:")} ${p.next}`);
  } else {
    line(`  ${ui.accent("●")} ${ui.bold(b.headline || "Today's brief")}  ${ui.dim(b.for_date ?? "")}`);
  }
  if (b.preparing) line(`  ${ui.warn("Still preparing:")} Ferris is still writing this brief. These are the key things so far.`);
  line("");
  const moves = (b.moves || []).filter((m) => !m.done);
  const shown = [
    printMoves(moves, { link, ofDay: project ? b.counts?.day_moves : 0 }),
    printCalls(b.quick_calls || [], { withProject: !project }),
    printComing(b.coming_up),
  ].some(Boolean);
  if (!shown) info(project ? "Nothing in this project needs you today" : "Nothing needs you today");
  const o = b.other_projects;
  if (project && o && (o.moves || o.quick_calls)) {
    const parts = [o.moves ? `${o.moves} move${o.moves === 1 ? "" : "s"}` : null, o.quick_calls ? `${o.quick_calls} quick call${o.quick_calls === 1 ? "" : "s"}` : null].filter(Boolean);
    info(`${parts.join(" and ")} in your other projects · ${ui.accent("ferris brief --all")}`);
  }
}

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "ferris.js");

/** Keep waiting for a brief that is still being written, in a detached process: it records when the brief is ready
 * so the next message in the session can say so (ferris check --prompt). */
const followKey = (orgId, projectId) => `following-${orgId}-${projectId ?? "all"}`;

function followInBackground(args, key) {
  // one follower per brief at a time: each lasts up to 15 minutes
  const started = readCache(key)?.at;
  if (started && Date.now() - Date.parse(started) < 15 * 60 * 1000) return;
  writeCache(key, { at: new Date().toISOString() });
  try {
    const p = spawn(process.execPath, [BIN, "brief", "--follow", "--quiet", ...args], { detached: true, stdio: "ignore", env: { ...process.env, FERRIS_FOLLOW_KEY: key }, cwd: process.cwd() });
    p.unref();
  } catch {}
}

export async function runBrief(args) {
  // the background follower, however it ends, lets the next brief start one
  const ownKey = process.env.FERRIS_FOLLOW_KEY;
  if (ownKey) process.on("exit", () => {
    try {
      writeCache(ownKey, {});
    } catch {}
  });
  const { values } = parseArgs({
    args,
    options: {
      "no-prep": { type: "boolean" },
      all: { type: "boolean" },
      follow: { type: "boolean" },
      quiet: { type: "boolean" },
      wait: { type: "string" },
      json: { type: "boolean" },
      api: { type: "string" },
      org: { type: "string" },
    },
  });
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  const org = values.org ? await pickOrg(api, values.org, { interactive: false }) : link?.organization_id ? { id: link.organization_id, name: link.organization_name } : await pickOrg(api, null, { interactive: ui.interactive && !values.quiet });
  // in a workspace linked to a project, its part of the day; --all (or an org-only link) for the whole day
  const projectId = !values.all && !values.org && link?.organization_id === org.id ? link?.project_id : undefined;
  const follow = Boolean(values.follow);
  const quiet = Boolean(values.quiet);

  const prep = !values["no-prep"] && !follow;
  // an agent shows what is ready quickly and hears about the rest later; a person at a terminal can watch it fill in
  const waitS = Math.max(0, Number(values.wait ?? (follow ? 900 : ui.interactive ? 300 : 20)));
  const what = projectId ? `today's brief for ${link.project_name}` : "today's brief";
  const read = () => fetchBrief(api, org.id, { prep: false, projectId });
  let b = quiet ? await (prep ? fetchBrief(api, org.id, { prep, projectId }) : read()) : await spin(prep ? `Asking Ferris for ${what}` : `Reading ${what}`, () => fetchBrief(api, org.id, { prep, projectId }), { done: null });
  if (!quiet) markBriefOpened(org.id, projectId);
  if ((prep || follow) && b?.preparing && waitS > 0) {
    if (!values.json && !quiet && ui.interactive) printBrief(b, link);
    const until = Date.now() + waitS * 1000;
    const poll = async () => {
      let cur = b;
      while (cur?.preparing && Date.now() < until) {
        await sleep(Number(process.env.FERRIS_BRIEF_POLL_MS) || 15000); // the web app's interval
        cur = await read();
      }
      return cur;
    };
    b = quiet ? await poll() : await spin("Waiting for Ferris to finish the brief", poll, { done: null, minMs: 0 });
  }
  const scope = [org.id, projectId];
  if (b?.preparing) {
    if (!follow) {
      updateBriefScope(...scope, { pending: new Date().toISOString(), ready_at: undefined, told: undefined });
      followInBackground([...(values.all ? ["--all"] : []), ...(values.org ? ["--org", values.org] : []), ...(values.api ? ["--api", values.api] : [])], followKey(org.id, projectId));
    }
  } else if (b) {
    // finished: a background follower leaves it for the next message to mention; a follow the agent ran itself has
    // been seen already
    updateBriefScope(...scope, { ready_at: new Date().toISOString(), ...(quiet ? {} : { told: true }) });
  }
  if (quiet) return 0;
  if (values.json) return line(JSON.stringify(b, null, 1)), 0;
  if (follow && !b?.preparing) ok("Your brief is ready");
  printBrief(b, link);
  if (b?.preparing) info(follow ? "Ferris is still writing; try again later" : `Ferris is still writing the rest · ${ui.accent("ferris brief --follow")} waits for it`);
  line("");
  return 0;
}

// ---- ferris api / token

export const API_HELP = `ferris api <path> [--method M] [--data JSON|@file]    call /ferris/v1 as you (e.g. ferris api /projects)
ferris api --tool NAME [--args JSON]                      call a Ferris MCP tool as you
ferris token                                              print a fresh access token (for scripts; treat it like a password)`;

export async function runApi(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { method: { type: "string" }, data: { type: "string" }, tool: { type: "string" }, args: { type: "string" }, api: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help || (!positionals[0] && !values.tool)) return line(API_HELP), values.help ? 0 : 1;
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  const parse = (s) => {
    if (s === undefined) return undefined;
    let text = s;
    if (s.startsWith("@")) {
      try {
        text = fs.readFileSync(s.slice(1), "utf8");
      } catch (e) {
        throw new CliError(`can't read ${s.slice(1)} (${e.code ?? e.message})`);
      }
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new CliError("--data/--args must be JSON");
    }
  };
  const method = (values.method || (values.data ? "POST" : "GET")).toUpperCase();
  if (values.data !== undefined && (method === "GET" || method === "HEAD")) throw new CliError(`--data can't be sent with ${method}; pass --method POST, PUT or PATCH`);
  const out = values.tool
    ? await callTool(api, values.tool, parse(values.args) ?? {})
    : await rest(api, positionals[0], { method, body: parse(values.data) });
  line(typeof out === "string" ? out : JSON.stringify(out, null, 1));
  return 0;
}

export async function runToken(args) {
  const { values } = parseArgs({ args, options: { api: { type: "string" } } });
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  const t = await accessToken(api);
  process.stdout.write(`${t}\n`);
  if (process.stdout.isTTY) process.stderr.write(ui.dim("  This token acts as you for about an hour. Don't paste it anywhere public.\n"));
  return 0;
}

// ---- ferris connect: register the Ferris MCP server with each agent

export const CONNECT_HELP = `ferris connect [--agent claude|codex|cursor]... [--api URL]
  Register the Ferris MCP server with your coding agents, so they can use Ferris's tools (tasks, documents, search).
  Each agent then signs in to Ferris itself the first time (Claude Code: /mcp; Codex: codex mcp login).
  For production the server is named "ferris"; another environment gets its own name (e.g. "ferris-dev").`;

export function serverName(api) {
  const host = new URL(api).hostname;
  if (host === "api.tryferris.app") return "ferris";
  if (host === "api.tryferris.dev") return "ferris-dev";
  if (host === "localhost" || host === "127.0.0.1") return "ferris-local";
  return `ferris-${host.split(".")[0]}`;
}

function writeCursorMcp(name, url) {
  const p = path.join(AGENTS.cursor.configDir(), "mcp.json");
  let s = {};
  if (fs.existsSync(p)) {
    try {
      s = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      throw new CliError(`${tilde(p)} is not valid JSON; fix it, then run ferris connect again`);
    }
    if (!s || typeof s !== "object" || Array.isArray(s) || (s.mcpServers != null && (typeof s.mcpServers !== "object" || Array.isArray(s.mcpServers)))) {
      throw new CliError(`${tilde(p)} is not a Cursor MCP settings object; fix it, then run ferris connect again`);
    }
  }
  if (s.mcpServers?.[name]?.url === url) return { changed: false, file: p };
  if (fs.existsSync(p)) fs.copyFileSync(p, `${p}.bak-${Date.now()}`);
  s.mcpServers = { ...(s.mcpServers || {}), [name]: { url } };
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
  return { changed: true, file: p };
}

export async function runConnect(args) {
  const { values } = parseArgs({ args, options: { agent: { type: "string", multiple: true }, api: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return line(CONNECT_HELP), 0;
  const link = readLink();
  const api = resolveApi(values.api ?? link?.api);
  const url = `${api}/ferris/mcp`;
  const name = serverName(api);
  let ids = parseAgents(values.agent);
  if (!ids.length) ids = Object.keys(await detectAgents());
  if (!ids.length) throw new CliError("no coding agent found; pass --agent claude|codex|cursor");
  line("");
  const already = connectedAgents(api);
  let failed = 0;
  for (const id of ids) {
    if (already[id]) {
      ok(`${AGENTS[id].label} already connected to ${url}`);
      continue;
    }
    if (id === "claude") {
      const r = await spin(`Adding ${name} to Claude Code`, () => runAsync("claude", ["mcp", "add", "--transport", "http", "--scope", "user", name, url]), { done: null });
      if (r.status !== 0) failed++, warn(`Claude Code: ${(r.stderr || r.stdout).trim() || "claude mcp add failed"}`);
      else ok(`Claude Code: added ${ui.bold(name)} ${ui.dim(`· run /mcp in a session and sign in`)}`);
    } else if (id === "codex") {
      const r = await spin(`Adding ${name} to Codex`, () => runAsync("codex", ["mcp", "add", name, "--url", url]), { done: null });
      if (r.status !== 0) failed++, warn(`Codex: ${(r.stderr || r.stdout).trim() || "codex mcp add failed"}`);
      else ok(`Codex: added ${ui.bold(name)} ${ui.dim(`· sign in with codex mcp login ${name}`)}`);
    } else {
      const r = writeCursorMcp(name, url);
      ok(`Cursor: ${r.changed ? "added" : "already has"} ${ui.bold(name)} ${ui.dim(`in ${tilde(r.file)} · Cursor asks you to sign in on first use`)}`);
    }
  }
  if (name === "ferris") info(`For Ferris's skills too, install the plugin: ${ui.accent("/plugin install ferris --marketplace https://github.com/ferris-ai/ferris-mcp.git")}`);
  line("");
  return failed ? 1 : 0;
}



// ---- ferris sync: upload a linked local project's documents to its Ferris project

export const SYNC_HELP = `ferris sync [local-project] [--yes] [--dry-run]
  Upload the local project's source documents to the linked Ferris project, so Ferris builds its own state from them.
  Only files Ferris does not have yet go up; what was sent is remembered in .ferris/projects/<slug>/link.json. A file
  that changed since it was sent keeps its name, which Ferris already has: replace it in the app. The first sync
  lists the files and asks first (they are client documents); --yes skips the question.`;

function manifestFiles(slug) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(projectsDir(), slug, "sources.manifest.json"), "utf8"));
    return Object.entries(m).map(([p, v]) => ({ path: p, sha1: v.sha1, size: v.size }));
  } catch {
    return [];
  }
}

/**
 * What a sync would do: `todo` = files Ferris does not have yet; `changed` = files sent before that changed since.
 * Ferris refuses a second document with a name it already has, so a changed file (or another with the same name)
 * is not sent again: it is replaced in the app.
 */
function syncPlan(slug, sent) {
  const names = new Set(Object.keys(sent).map((p) => path.basename(p).toLowerCase()));
  const todo = [];
  const changed = [];
  for (const f of manifestFiles(slug)) {
    if (!fs.existsSync(f.path)) continue;
    if (sent[f.path]) {
      if (sent[f.path].sha1 !== f.sha1) changed.push(f);
      continue;
    }
    const name = path.basename(f.path).toLowerCase();
    if (names.has(name)) changed.push(f);
    else {
      names.add(name);
      todo.push(f);
    }
  }
  return { todo, changed };
}

/** Files of a local project Ferris does not have yet. Local only. */
export function unsyncedFiles(slug, { evenIfNeverSynced = false, projectId } = {}) {
  const m = readMap(slug) ?? (evenIfNeverSynced ? {} : null);
  if (!m?.ferris_project_id && !evenIfNeverSynced) return null;
  // files sent to another Ferris project (before a re-link) do not count as sent to this one
  const sent = projectId && m.ferris_project_id && m.ferris_project_id !== projectId ? {} : m.uploaded || {};
  return syncPlan(slug, sent).todo;
}

async function uploadDocument(api, projectId, file) {
  const { apiRequest } = await import("../auth/session.js");
  const form = new FormData();
  form.append("project_id", projectId);
  form.append("file", new Blob([fs.readFileSync(file)]), path.basename(file));
  return apiRequest(api, "/ferris/v1/documents", { method: "POST", body: form, timeoutMs: 10 * 60 * 1000 });
}

export async function runSync(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean", short: "y" }, "dry-run": { type: "boolean" }, api: { type: "string" } } });
  const link = readLink();
  const locals = localProjects();
  const slug = positionals[0] ?? (locals.length === 1 ? locals[0] : null);
  if (!slug || !locals.includes(slug)) throw new CliError(locals.length ? `name the local project: ${locals.join(", ")}` : "no local project-state project in this workspace");
  const project = projectOf(slug, link);
  if (!project) throw new CliError(`link ${slug} to a Ferris project first: ferris link (or ferris link --local ${slug} --project NAME)`);
  const { api } = needSignIn(values.api ?? link?.api);
  const mapFile = mapPath(slug);
  let m = readMap(slug) ?? {};
  // files sent to another project (the workspace was re-linked) are not "sent" for this one
  if (m.ferris_project_id && m.ferris_project_id !== project.id) m = { ...(m.linked_locally ? m : {}), map: [], uploaded: {} };
  m.ferris_project_id = project.id;
  m.ferris_project_name = project.name;
  const sent = (m.uploaded ||= {});
  const { todo, changed } = syncPlan(slug, sent);
  line("");
  if (changed.length) {
    warn(`${changed.length} file${changed.length === 1 ? "" : "s"} not sent: Ferris already has a document with that name (sent before and changed since, or another file of the same name). Replace or rename ${changed.length === 1 ? "it" : "them"} in the app.`);
    for (const f of changed.slice(0, 5)) line(`    ${ui.dim("·")} ${path.basename(f.path)}`);
    if (changed.length > 5) line(`    ${ui.dim(`… and ${changed.length - 5} more`)}`);
  }
  if (!todo.length) {
    ok(`${slug}: Ferris has every document${changed.length ? " (by name)" : ""} in ${project.name}`);
    line("");
    return 0;
  }
  const mb = (todo.reduce((n, f) => n + (f.size || 0), 0) / 1e6).toFixed(1);
  line(`  ${todo.length} document${todo.length === 1 ? "" : "s"} (${mb} MB) from ${ui.bold(slug)} would go to ${ui.bold(project.name)}:`);
  for (const f of todo.slice(0, 12)) line(`    ${ui.dim("·")} ${path.basename(f.path)}`);
  if (todo.length > 12) line(`    ${ui.dim(`… and ${todo.length - 12} more`)}`);
  line("");
  if (values["dry-run"]) return 0;
  const first = !Object.keys(sent).length;
  if (!values.yes) {
    if (!ui.interactive) throw new CliError(`${first ? "first sync: " : ""}confirm with --yes after checking the list above`);
    if (!(await confirm(`Upload ${todo.length === 1 ? "it" : "them"} to Ferris?`))) {
      info("Nothing was uploaded");
      return 0;
    }
  }
  let n = 0;
  const failed = [];
  for (const [i, f] of todo.entries()) {
    let r;
    try {
      r = await spin(`Uploading ${path.basename(f.path)} (${i + 1}/${todo.length})`, () => uploadDocument(api, project.id, f.path), { done: null });
    } catch (e) {
      // one refused file (too large, say) must not hold back the rest; it is tried again next time. A sign-in or
      // network failure stops the run: every later file would fail the same way.
      if (/could not reach|sign-in|not signed in| failed \((401|403)\)/.test(e.message)) {
        if (failed.length || n) fs.writeFileSync(mapFile, JSON.stringify(m, null, 1) + "\n");
        throw e;
      }
      if (/already exists/i.test(e.message)) {
        // Ferris has a document of that name this sync did not send: record it, so later syncs stop retrying
        sent[f.path] = { sha1: f.sha1, document_id: null, at: new Date().toISOString(), existing: true };
        fs.writeFileSync(mapFile, JSON.stringify(m, null, 1) + "\n");
        warn(`${path.basename(f.path)} not sent: Ferris already has a document with that name. Replace or rename it in the app.`);
        continue;
      }
      failed.push(path.basename(f.path));
      warn(`${path.basename(f.path)} was not uploaded: ${e.message}`);
      continue;
    }
    sent[f.path] = { sha1: f.sha1, document_id: r?.document_id ?? r?.id ?? r?.document?.id ?? null, at: new Date().toISOString() };
    n++;
    fs.writeFileSync(mapFile, JSON.stringify(m, null, 1) + "\n"); // after each file, so an interrupted sync resumes
  }
  ok(`Uploaded ${n} document${n === 1 ? "" : "s"} to ${project.name}; Ferris processes them in the background`);
  if (failed.length) warn(`${failed.length} not uploaded (listed above); ferris sync tries them again`);
  line("");
  return failed.length ? 1 : 0;
}
