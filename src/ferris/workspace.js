// The workspace's link to Ferris (.ferris/link.json: an organization and, optionally, one of its projects) and the
// small cache the session-start check reads (.ferris/cache/). Ids and names only; never a token.
import fs from "node:fs";
import path from "node:path";
import { configDir, loadCredential } from "../auth/store.js";
import { ensureStateHome, findStateHome, stateHome } from "../paths.js";
import { listOf, rest } from "./client.js";

const linkPath = (home = findStateHome() ?? stateHome()) => path.join(home, "link.json");
const cacheDir = (home = findStateHome() ?? stateHome()) => path.join(home, "cache");

function readJson(p) {
  try {
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    return d && typeof d === "object" ? d : null;
  } catch {
    return null;
  }
}

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1) + "\n");
  fs.renameSync(tmp, p);
}

/** The workspace link, or null. Only from an existing .ferris (never creates one). */
export function readLink() {
  const home = findStateHome();
  return home ? readJson(linkPath(home)) : null;
}

export function writeLink(link) {
  const home = ensureStateHome();
  writeJson(linkPath(home), link);
  return linkPath(home);
}

export function removeLink() {
  const home = findStateHome();
  if (!home || !fs.existsSync(linkPath(home))) return false;
  fs.rmSync(linkPath(home));
  return true;
}

export function readCache(name) {
  const home = findStateHome();
  return home ? readJson(path.join(cacheDir(home), `${name}.json`)) : null;
}

export function writeCache(name, obj) {
  const home = findStateHome();
  if (!home) return null;
  writeJson(path.join(cacheDir(home), `${name}.json`), obj);
  return obj;
}

/** Signed-in state for the workspace's API: {api, cred} or null. Local only (Keychain read), no network. */
export function signedIn(api) {
  const cred = loadCredential(api);
  return cred ? { api, cred } : null;
}

/**
 * The signed-in user's actor in a project. The external API has no "me" for actors, so: the member row with the
 * user's id gives their name, and the project's human actor with that display name is theirs. Ambiguous or missing
 * matches return null rather than a guess. Cached per project.
 */
export async function myActor(api, projectId, userId) {
  const cache = readCache("actors") ?? {};
  const key = `${userId}:${projectId}`;
  if (cache[key]?.actor_id) return cache[key].actor_id;
  const actors = listOf(await rest(api, `/projects/${projectId}/actors`), "actors");
  // newer servers mark the caller's actor; older ones need the name match below
  const marked = actors.find((a) => a.is_you === true);
  if (marked || actors.some((a) => "is_you" in a)) {
    if (!marked) return null;
    cache[key] = { actor_id: marked.actor_id, at: new Date().toISOString() };
    writeCache("actors", cache);
    return marked.actor_id;
  }
  const members = listOf(await rest(api, `/projects/${projectId}/members`), "members");
  const me = members.find((m) => m.user_id === userId);
  if (!me?.name) return null;
  const norm = (s) => String(s || "").trim().toLowerCase();
  const hits = actors.filter((a) => a.actor_type !== "agent" && norm(a.display_name) === norm(me.name));
  if (hits.length !== 1) return null;
  cache[key] = { actor_id: hits[0].actor_id, at: new Date().toISOString() };
  writeCache("actors", cache);
  return hits[0].actor_id;
}

/** Projects of an org the user can see (all pages). */
export async function orgProjects(api, orgId) {
  const out = [];
  for (let offset = 0; offset < 2000; offset += 200) {
    const body = await rest(api, "/projects", { query: { limit: 200, offset } });
    const page = listOf(body, "projects");
    out.push(...page.filter((p) => !orgId || p.organization_id === orgId));
    if (!page.length || (page.length < 200 && !body?.has_more)) break;
  }
  return out;
}

/** Rank names by how well they match the folder name (for the link picker). */
export function byFolderMatch(items, folder, name = (x) => x.name) {
  const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
  const f = new Set(words(folder));
  const score = (x) => words(name(x)).filter((w) => f.has(w)).length;
  return [...items].map((x, i) => ({ x, s: score(x), i })).sort((a, b) => b.s - a.s || a.i - b.i).map((r) => ({ ...r.x, _match: r.s }));
}

// ---- per-person state (not per folder): ~/.config/ferris/<name>.json
// What should happen once for the person, whichever workspace they are in: the brief offered or opened today,
// org-wide items already raised, and the index of linked workspaces.

export function readUserState(name) {
  return readJson(path.join(configDir(), `${name}.json`));
}

export function writeUserState(name, obj) {
  writeJson(path.join(configDir(), `${name}.json`), obj);
  return obj;
}

export const today = () => new Date().toLocaleDateString("en-CA");

/** The brief scope a workspace sees: one project, or the whole org day. */
export const briefScope = (orgId, projectId) => `${orgId}:${projectId || "all"}`;

export function briefOpenedToday(orgId, projectId) {
  const b = readUserState("brief");
  return b?.date === today() && Boolean(b.scopes?.[briefScope(orgId, projectId)]?.opened);
}

/** Merge fields into today's state for one brief scope (opened, and a brief still being written: pending, ready_at,
 * told). A field set to undefined is dropped. */
export function updateBriefScope(orgId, projectId, patch) {
  const b = readUserState("brief");
  const day = b?.date === today() ? b : { date: today(), scopes: {} };
  const k = briefScope(orgId, projectId);
  day.scopes[k] = JSON.parse(JSON.stringify({ ...(day.scopes[k] || {}), ...patch }));
  writeUserState("brief", day);
  return day.scopes[k];
}

export function markBriefOpened(orgId, projectId) {
  updateBriefScope(orgId, projectId, { opened: true, at: new Date().toISOString() });
}

/** Today's briefs in an organization that finished after the user saw a partial one and were not mentioned since:
 * [{scope, project_id}] */
export function briefsReadyUntold(orgId) {
  const b = readUserState("brief");
  if (b?.date !== today()) return [];
  return Object.entries(b.scopes || {})
    .filter(([k, v]) => k.startsWith(`${orgId}:`) && v.pending && v.ready_at && !v.told)
    .map(([k]) => ({ scope: k, project_id: k.slice(orgId.length + 1) === "all" ? null : k.slice(orgId.length + 1) }));
}

// ---- the index of linked workspaces

export function indexWorkspace(root, link) {
  const idx = readUserState("workspaces") ?? {};
  if (link) idx[root] = { organization_id: link.organization_id, organization_name: link.organization_name, project_id: link.project_id ?? null, project_name: link.project_name ?? null, linked_at: link.linked_at };
  else delete idx[root];
  writeUserState("workspaces", idx);
  return idx;
}

/** Linked workspaces that still exist (folders that were deleted or unlinked by hand are dropped). */
export function linkedWorkspaces() {
  const idx = readUserState("workspaces") ?? {};
  let changed = false;
  for (const root of Object.keys(idx)) {
    if (!fs.existsSync(path.join(root, ".ferris", "link.json"))) {
      delete idx[root];
      changed = true;
    }
  }
  if (changed) writeUserState("workspaces", idx);
  return idx;
}
