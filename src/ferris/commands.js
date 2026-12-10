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
import { callTool, listOf, listTools, resolveApi, rest } from "./client.js";
import { numberedDeliverables, pickItem, planList } from "./plan.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { days, fmtDate, wrap } from "./format.js";
import { byFolderMatch, indexWorkspace, linkedWorkspaces, markBriefOpened, myActor, updateBriefScope, orgProjects, readCache, readLink, removeLink, signedIn, writeCache, writeLink } from "./workspace.js";

const OPEN = ["backlog", "pending", "in_progress", "review", "blocked"];

/** The signed-in session for --api (or the default API), or a clear error. */
export function needSignIn(flag) {
  const api = resolveApi(flag);
  const s = signedIn(api);
  if (!s) throw new CliError(`not signed in to ${api} · run ferris login`);
  return s;
}

/** The one item whose id or name is q, else the one whose name contains it, else null. More than one is an error that
 * lists them, not a guess: copies of a project share its name. */
export const match = (items, q, name = (x) => x.name) => {
  const n = String(q).toLowerCase();
  const byId = items.find((x) => x.id === q || (x.actor_id && x.actor_id === q));
  if (byId) return byId;
  // the short id the list below prints
  if (/^[0-9a-f]{8,}$/i.test(q)) {
    const pre = items.filter((x) => x.id && String(x.id).toLowerCase().startsWith(n));
    if (pre.length === 1) return pre[0];
  }
  const pick = (hits) => {
    if (hits.length <= 1) return hits[0] ?? null;
    const list = hits.slice(0, 5).map((x) => `${name(x)}${x.id ? ` (${String(x.id).slice(0, 8)})` : ""}`).join(", ");
    throw new CliError(`"${q}" matches ${hits.length}: ${list}${hits.length > 5 ? ", ..." : ""}. Pass more of the name, or the id`);
  };
  const exact = items.filter((x) => name(x).toLowerCase() === n);
  return exact.length ? pick(exact) : pick(items.filter((x) => name(x).toLowerCase().includes(n)));
};

export async function pickOrg(api, flag, { interactive }) {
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

export const LINK_HELP = `ferris link [--org NAME|ID] [--project NAME|ID | --org-only] [--sync on|off] [--api URL]
  Link this workspace (the folder you open in your agent) to a Ferris organization and, optionally, one of its
  projects. With one organization it is chosen for you. Writes .ferris/link.json (ids and names only). Warns when
  another folder is already linked to the same project. When the workspace has local projects, it asks once whether
  to send their documents to the Ferris project automatically: a yes sends the ones waiting now, then new and changed
  ones as they arrive (the session hooks send them in the background). Off a terminal, --sync on or off answers it.
ferris link --sync on|off        turn automatic sending on or off for the linked workspace
ferris link --local LOCAL-PROJECT [--org O] --project P
  Link one local project-state project to its own Ferris project, for a workspace that holds several. It takes
  precedence over the workspace's link for that project's sync, deliverable map and session-start check.
ferris link map [local-project] [--yes] [--json]
  Match a local project's deliverables to its Ferris project's deliverables, so the session-start check can tell you when
  the two disagree. Shows the pairs; --yes saves them.
ferris link list                 every workspace you have linked, and to what
ferris unlink [--local LOCAL-PROJECT]   remove the workspace's link (or one local project's)`;

export async function runLink(args) {
  if (args[0] === "map") return runLinkMap(args.slice(1));
  if (args[0] === "list") return runLinkList(args.slice(1));
  const { values } = parseArgs({
    args,
    options: { org: { type: "string" }, project: { type: "string" }, "org-only": { type: "boolean" }, local: { type: "string" }, sync: { type: "string" }, api: { type: "string" }, yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(LINK_HELP), 0;
  if (values.sync && !["on", "off"].includes(values.sync)) throw new CliError("--sync takes on or off");
  if (values.local) return runLinkLocal(values);
  if (values.sync && !values.org && !values.project && !values["org-only"] && readLink()) return runLinkSync(values);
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
  if (values.sync === "on" && !project) throw new CliError("documents go to a Ferris project: link one with ferris link --project NAME --sync on");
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
  const before = readLink();
  // the answer about sending documents stays with the same project
  if (project && before?.project_id === project.id && typeof before.auto_sync === "boolean") link.auto_sync = before.auto_sync;
  const p = writeLink(link);
  indexWorkspace(path.dirname(path.dirname(p)), link); // the workspace folder, not .ferris
  ok(`Linked this workspace to ${ui.bold(project ? `${project.name}` : org.name)}${project ? ui.dim(` · ${org.name}`) : ui.dim(" (whole organization)")}`);
  info(`Saved in ${tilde(p)}`);
  let bad = false;
  if (project) {
    const { askAutoSync, linkedLocals, sendAll } = await import("./sync.js");
    const locals = linkedLocals(link).filter((x) => x.project.id === project.id);
    const answer = values.sync || typeof link.auto_sync !== "boolean" ? await askAutoSync(locals, project, values.sync, { interactive }) : link.auto_sync;
    if (typeof answer === "boolean" && answer !== link.auto_sync) writeLink({ ...link, auto_sync: answer });
    if (answer === true && locals.length) {
      line("");
      bad = !(await sendAll(api, locals));
      info("From now on new and changed documents go to Ferris on their own while you work in your agent");
    } else if (answer === false) info(`Documents are not sent on their own; your agent offers ${ui.accent("ferris sync")} when new ones arrive`);
  }
  const locals = localProjects();
  if (project && locals.length) {
    line("");
    info(`Match a local project's deliverables to ${project.name}'s: ${ui.accent(`ferris link map ${locals[0]}`)}`);
  }
  line("");
  return bad ? 1 : 0;
}

/** ferris link --sync on|off on a linked workspace: the answer changes, and a yes sends what is waiting. */
async function runLinkSync(values) {
  const { autoLocals, sendAll, setAutoSync } = await import("./sync.js");
  const on = values.sync === "on";
  const link = setAutoSync(on, values.api);
  line("");
  if (!on) {
    ok(`Documents are no longer sent on their own; your agent offers ${ui.accent("ferris sync")} when new ones arrive`);
    line("");
    return 0;
  }
  ok(`New and changed documents now go to ${link.project_name ?? "their Ferris projects"} on their own`);
  const locals = autoLocals(link);
  if (!locals.length) {
    info(`This workspace has no local project that belongs to ${link.project_name ?? "its Ferris project"} yet`);
    line("");
    return 0;
  }
  const { api } = needSignIn(values.api ?? link.api);
  const good = await sendAll(api, locals);
  line("");
  return good ? 0 : 1;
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

// ---- deliverable map (local project-state <-> Ferris deliverables)

export function localProjects() {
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

/** Greedy one-to-one pairs of local and Ferris deliverables by title overlap, best first. */
export function proposeMap(deliverables, ferrisDeliverables, min = 0.5) {
  const pairs = [];
  for (const d of deliverables) for (const e of ferrisDeliverables) pairs.push({ d, e, s: similarity(d.title, e.title) });
  pairs.sort((x, y) => y.s - x.s);
  const usedD = new Set();
  const usedE = new Set();
  const out = [];
  for (const p of pairs) {
    if (p.s < min || usedD.has(p.d.id) || usedE.has(p.e.id)) continue;
    usedD.add(p.d.id);
    usedE.add(p.e.id);
    out.push({ deliverable: p.d.id, deliverable_title: p.d.title, ferris_id: p.e.id, ferris_title: p.e.title, score: Math.round(p.s * 100) / 100 });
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

export function writeMap(slug, obj) {
  // the background sync and the hooks read it too: a reader never sees half a file
  const p = mapPath(slug);
  const tmp = `${p}.tmp-${process.pid}`;
  const text = JSON.stringify(obj, null, 1) + "\n";
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, p);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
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
  const items = await planList(api, project.id, "deliverables");
  const pairs = proposeMap(deliverables, items.filter((e) => e.status !== "cancelled"));
  const result = { local_project: slug, ferris_project: project.name, pairs, unmatched: deliverables.filter((d) => !pairs.some((p) => p.deliverable === d.id)).map((d) => d.id) };
  if (values.json) line(JSON.stringify(result, null, 1));
  else {
    line("");
    line(`  ${ui.bold(slug)} deliverables ↔ ${ui.bold(project.name)} deliverables`);
    if (!pairs.length) info("No titles match closely enough");
    for (const p of pairs) line(`    ${ui.accent(p.deliverable.padEnd(6))} ${p.deliverable_title}  ${ui.dim("↔")}  ${p.ferris_title} ${ui.dim(`(${Math.round(p.score * 100)}%)`)}`);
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

// Status ladders, local deliverable vs Ferris deliverable, for the "they disagree" check.
const LOCAL_RANK = { not_started: 0, in_progress: 1, delivered: 2, reported_accepted: 2, accepted: 3 };
const FERRIS_RANK = { backlog: 0, pending: 0, in_progress: 1, blocked: 1, review: 2, completed: 3, cancelled: -1 };

/** Mapped pairs whose statuses clearly disagree. */
export function disagreements(slug, ferrisById) {
  const m = readMap(slug);
  if (!m?.map?.length) return [];
  const local = Object.fromEntries(localDeliverables(slug).map((d) => [d.id, d]));
  const out = [];
  for (const p of m.map) {
    const d = local[p.deliverable];
    const e = ferrisById[p.ferris_id ?? p.epic_id]; // maps saved before the rename say epic_id
    if (!d || !e) continue;
    const a = LOCAL_RANK[d.status];
    const b = FERRIS_RANK[e.status];
    if (a === undefined || b === undefined) continue;
    if (b === -1 || (a === 3) !== (b === 3) || Math.abs(a - b) >= 2) {
      out.push({ deliverable: d.id, title: d.title, local: d.status, as_of: d.as_of, ferris_id: e.id, ferris_title: e.title, ferris: e.status });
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
    app: appAddress(api),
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
  if (link && data.local_projects.length) {
    if (link.auto_sync === true) info(`Documents go to Ferris on their own ${ui.dim("· ferris link --sync off")}`);
    else info(`Documents go to Ferris when you say so ${ui.dim("· ferris sync, or ferris link --sync on")}`);
  }
  line("");
  return 0;
}

// ---- ferris tasks

export const TASKS_HELP = `ferris tasks [--mine] [--assigned|--mentions|--created] [--status S]... [--priority P]
             [--deliverable NAME|N] [--planned|--committed] [--project NAME|ID | --all] [--json]
  Tasks from Ferris. Default: the linked project's open tasks. --mine: yours (assigned, mentioning you, or created
  by you) like the Inbox; --all: every project in the linked organization. --planned: only tasks Ferris planned that
  nobody committed to yet (ferris task T-n --commit commits one); --committed: only committed ones. Not covered yet: tasks for your assistant,
  workers you sponsor, and the Inbox's "Active" filter (it needs dependency data the public API does not return).`;

async function tasksFor(api, project, userId, { mine, kinds, status, unknown, deliverable, commitment }) {
  const statuses = status?.length ? status : OPEN;
  // names for the people on each task, read alongside the tasks; a list that fails leaves only the ids
  const actors = rest(api, `/projects/${project.id}/actors`).then((b) => listOf(b, "actors"), () => []);
  const people = actors.then((list) => new Map(list.map((a) => [a.actor_id, a.display_name])));
  // for --mine: who you are, from the same read; the tasks that mention you are read alongside the list
  const meP = mine ? actors.then(async (list) => list.find((a) => a.is_you === true)?.actor_id ?? (await myActor(api, project.id, userId))) : null;
  const mentionedP =
    mine && kinds.mentions
      ? meP.then(async (me) => (me ? new Set(listOf(await rest(api, `/projects/${project.id}/tasks`, { query: { status: statuses, mentioned_actor_id: me, limit: 200 } }), "tasks").map((t) => t.id)) : new Set()))
      : null;
  // a failed list page throws first: these are awaited below, and must not end the process unhandled before that
  meP?.catch(() => {});
  mentionedP?.catch(() => {});
  const all = [];
  const scope = { ...(deliverable ? { deliverable_id: deliverable.id } : {}), ...(commitment ? { commitment } : {}) };
  for (let offset = 0; offset < 2000; offset += 200) {
    const page = listOf(await rest(api, `/projects/${project.id}/tasks`, { query: { status: statuses, ...scope, limit: 200, offset } }), "tasks");
    // a server without the commitment filter ignores it and sends rows without the field: say so, not list them all
    if (commitment && page.some((t) => !("commitment" in t))) throw new CliError("this Ferris server does not support --planned or --committed yet");
    if (deliverable && page.some((t) => !("deliverable_id" in t))) throw new CliError("this Ferris server does not support --deliverable yet");
    all.push(...page.filter((t) => !deliverable || t.deliverable_id === deliverable.id));
    if (page.length < 200) break; // the task list has no has_more: a short page is the last one
  }
  const names = await people;
  for (const t of all) if (Array.isArray(t.assignees)) t.assignees = t.assignees.map((a) => ({ ...a, name: names.get(a.actor_id) ?? null }));
  if (!mine) return all.map((t) => ({ ...t, project_name: project.name, why: [] }));
  const me = await meP;
  if (!me) {
    unknown?.push(project.name);
    return [];
  }
  const mentioned = (await mentionedP) ?? new Set();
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

/** The tag a task list puts on a task Ferris planned and nobody committed to yet ("" for a committed one). */
export const plannedTag = (t) => (t.commitment === "planned" ? `${ui.accent("planned")} ` : "");

const PRIORITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

export async function runTasks(args) {
  const { values } = parseArgs({
    args,
    options: {
      mine: { type: "boolean" }, assigned: { type: "boolean" }, mentions: { type: "boolean" }, created: { type: "boolean" },
      status: { type: "string", multiple: true }, priority: { type: "string" }, project: { type: "string" }, all: { type: "boolean" },
      deliverable: { type: "string" }, planned: { type: "boolean" }, committed: { type: "boolean" },
      json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(TASKS_HELP), 0;
  if (values.planned && values.committed) throw new CliError("pass --planned or --committed, not both");
  const commitment = values.planned ? "planned" : values.committed ? "committed" : undefined;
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
  let deliverable = null;
  if (values.deliverable) {
    if (projects.length !== 1) throw new CliError("--deliverable needs one project: the linked one, or --project");
    const { items } = await numberedDeliverables(api, projects[0].id);
    const d = pickItem(items, values.deliverable, "deliverable");
    deliverable = { id: d.id, title: d.title ?? d.name };
  }
  const results = await spin(`Reading tasks from ${projects.length} project${projects.length === 1 ? "" : "s"}`, async ({ update }) => {
    const out = [];
    let done = 0;
    const queue = [...projects];
    const worker = async () => {
      for (let p; (p = queue.shift()); ) {
        out.push(...(await tasksFor(api, p, cred.user_id, { mine, kinds, status: values.status, unknown, deliverable, commitment })));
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
  const at = (t) => (projects.length === 1 ? [] : ["--project", arg(t.project_name ?? "")]);
  const planned = tasks.find((t) => t.commitment === "planned");
  const blocked = tasks.find((t) => t.status === "blocked");
  const next = [
    planned ? step(cmd("task", `T-${planned.task_number}`, ...at(planned)), "Ferris planned it: read it, then --commit") : null,
    blocked ? step(cmd("task", `T-${blocked.task_number}`, ...at(blocked), "--blockers"), "blocked: what it waits on") : null,
    tasks[0] ? step(cmd("task", `T-${tasks[0].task_number}`, ...at(tasks[0])), "read the first one before working on it") : null,
    !tasks.length && !mine ? step(cmd("plan"), "the plan behind the tasks") : null,
  ];
  if (values.json) {
    return printJson({ count: tasks.length, tasks: tasks.map(({ description, ...t }) => ({ ...t, ref: `T-${t.task_number ?? "?"}` })), ...(notYou.length ? { you_not_found_in: notYou } : {}) }, next);
  }
  line("");
  if (notYou.length) {
    warn(`Ferris could not tell which person is you in ${notYou.length === 1 ? notYou[0] : "any of these projects"}, so your tasks are not listed`);
    line("");
    return 0;
  }
  if (!tasks.length) {
    info(commitment === "planned" ? "No planned tasks" : mine ? "Nothing open for you here" : "No open tasks");
    line("");
    return 0;
  }
  let current = null;
  for (const t of tasks) {
    if (t.project_name !== current) {
      current = t.project_name;
      line(`  ${ui.bold(current)} ${ui.dim(String(tasks.filter((x) => x.project_name === current).length))}`);
    }
    const pr = t.priority === "critical" || t.priority === "high" ? ui.warn(t.priority) : ui.dim(t.priority || "");
    const owner = (t.assignees || []).find((a) => a.raci_role === "responsible")?.name;
    const tail = [t.status?.replace("_", " "), owner, fmtDate(t.due_date), t.why?.join(", ")].filter(Boolean).join(" · ");
    line(`    ${ui.dim(`T-${t.task_number ?? "?"}`.padEnd(7))} ${t.title}  ${plannedTag(t)}${pr}${tail ? ui.dim(` · ${tail}`) : ""}`);
  }
  line("");
  printNext(next);
  return 0;
}

// ---- ferris updates

const UPDATE_ORDER = ["client_question", "mention", "unblocked", "assigned", "meeting_action_item", "comment", "updated"];

export async function recentUpdates(api, { days = 7, projectId, orgId, limit = 50 } = {}) {
  // the route has no organization filter: across organizations, ask for its most so this one's are not crowded out
  const body = await rest(api, "/me/recent-updates", { query: { days, limit: orgId && !projectId ? 100 : limit, ...(projectId ? { project_id: projectId } : {}) } });
  let updates = body?.updates ?? [];
  if (orgId && !projectId) {
    // which projects are this organization's, kept for an hour; the list is read again when an update names a
    // project seen in neither (a new project, or one from another organization)
    const kept = readCache("org_projects");
    const fresh = kept?.org_id === orgId && Date.now() - Date.parse(kept.at) < 3600e3;
    const list = (v) => (fresh && Array.isArray(v) ? v : []);
    let ids = new Set(list(kept?.ids));
    const elsewhere = new Set(list(kept?.elsewhere));
    if (!fresh || updates.some((u) => !ids.has(u.project_id) && !elsewhere.has(u.project_id))) {
      ids = new Set((await orgProjects(api, orgId)).map((p) => p.id));
      for (const u of updates) if (!ids.has(u.project_id)) elsewhere.add(u.project_id);
      writeCache("org_projects", { org_id: orgId, at: new Date().toISOString(), ids: [...ids], elsewhere: [...elsewhere] });
    }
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
  return prep ? rest(api, `${p}/prep`, { method: "POST", query }) : rest(api, p, { query });
}

function printComing(cu) {
  const coming = [
    ...(cu?.meetings || []).map((m) => `${m.name ?? m.title ?? "Meeting"} ${ui.dim(m.starts_at ?? m.start ?? "")}`),
    ...(cu?.deadlines || []).map((d) => {
      // a milestone's date, marked when the client set it
      const label = d.kind === "milestone" ? `Milestone: ${d.label}` : d.label;
      const source = d.date_source === "client" ? " (client date)" : "";
      return `${label} ${ui.dim(`${d.project_name ?? ""} · ${fmtDate(d.date)}${source}`)}`;
    }),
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
    // days_late below zero is time to spare before the target
    const late = p.summary?.days_late;
    const health = { on_track: "on track", at_risk: "at risk", off_track: "off track", late: "late" }[p.health] ?? null;
    const label = p.status_label ?? health;
    // a paused project has no forecast; a label that already gives the days late isn't repeated
    const status = p.paused
      ? "Paused"
      : [label, late > 0 && !/days? late/i.test(label ?? "") ? `${days(late)} late` : null, p.summary?.target_date ? `target ${fmtDate(p.summary.target_date)}` : null].filter(Boolean).join(" · ");
    line(`  ${ui.accent("●")} ${ui.bold(p.name ?? link?.project_name ?? "This project")}${status ? `  ${ui.dim(status)}` : ""}  ${ui.dim(b.for_date ? fmtDate(b.for_date) : "")}`);
    // "Up next" so it doesn't read like the "Next:" command lines at the bottom
    if (p.next && !p.paused) line(wrap(`${ui.dim("Up next:")} ${String(p.next).replace(/^next( milestone)?:\s*/i, (_, m) => (m ? "Milestone: " : ""))}`, 2));
    if (p.note?.text && !p.paused) line(wrap(`${ui.dim(`Note${p.note.name ? ` on ${p.note.name}` : ""}:`)} ${p.note.text}`, 2));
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
  if (ownKey) process.on("exit", () => writeCache(ownKey, {}));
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
ferris api --tools [NAME] [--json]                        the MCP tools you can call; NAME: one tool's inputs
ferris token                                              print a fresh access token (for scripts; treat it like a password)`;

export async function runApi(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { method: { type: "string" }, data: { type: "string" }, tool: { type: "string" }, tools: { type: "boolean" }, args: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help || (!positionals[0] && !values.tool && !values.tools)) return line(API_HELP), values.help ? 0 : 1;
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  if (values.tools) return printTools(await listTools(api), positionals[0], values.json);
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

/** ferris api --tools: every tool's name and first sentence, or one tool's description and inputs. */
function printTools(tools, name, json) {
  if (name) {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new CliError(`no tool named ${name} · ferris api --tools lists them`);
    if (json) return printJson({ tool: t }), 0;
    line(`${t.name}\n\n${t.description ?? ""}\n\nInputs (--args JSON):\n${JSON.stringify(t.inputSchema ?? {}, null, 1)}`);
    return 0;
  }
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  if (json) return printJson({ tools: sorted.map((t) => ({ name: t.name, description: t.description ?? "" })) }), 0;
  if (!sorted.length) return line("No Ferris MCP tools are available to you"), 0;
  // the first sentence: up to a period followed by a capital letter or a line break, so "e.g. open ones" stays whole
  const first = (d) => String(d ?? "").split(/(?<=\.)\s+(?=[A-Z])|\n/)[0].trim();
  for (const t of sorted) line(`${t.name}  ${ui.dim(first(t.description))}`);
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

/** The Ferris app for an API: the API's address without "api.", or null when the API isn't named that way. */
export function appAddress(api) {
  const u = new URL(api);
  if (!u.hostname.startsWith("api.")) return null;
  return `${u.protocol}//${u.hostname.slice(4)}${u.port ? `:${u.port}` : ""}`;
}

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
