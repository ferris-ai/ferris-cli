// What the project knows (Ferris's project knowledge: meetings, documents and notes, searched through Hindsight by
// the search_project_context tool), and the rule that a task's context is read before the CLI changes anything on it.
import { CliError } from "../paths.js";
import { line, ui } from "../ui.js";
import { callTool, listOf, rest } from "./client.js";
import { readUserState, writeUserState } from "./workspace.js";

// How long reading a task's context counts for its writes.
const FRESH_MS = 2 * 60 * 60 * 1000;

/** REST first; servers without the route (before it shipped) answer through the MCP tool. */
export async function searchKnowledge(api, projectId, query, limit = 5) {
  const q = String(query).slice(0, 500);
  let body;
  try {
    body = await rest(api, `/projects/${projectId}/context`, { query: { query: q, limit } });
  } catch (e) {
    if (!/\((404|405)\)/.test(e.message)) throw e;
    body = await callTool(api, "search_project_context", { project_id: projectId, query: q, limit });
  }
  return listOf(body, "results").filter((r) => r?.text);
}

export function printKnowledge(results, { title = "What the project knows", max = 5 } = {}) {
  if (!results.length) {
    line(`  ${ui.dim(`${title}: nothing found`)}`);
    return;
  }
  line(`  ${ui.bold(title)}`);
  for (const r of results.slice(0, max)) {
    const text = String(r.text).replace(/\s+/g, " ").trim();
    line(`    · ${text.length > 280 ? `${text.slice(0, 277)}…` : text}${r.title ? ui.dim(`  (${r.title})`) : ""}`);
  }
}

/** Search for a task's context and remember that it was read. A search that fails still counts (and says so), so an
 * unreachable knowledge service never locks the user out of their own tasks. */
export async function readTaskContext(api, projectId, taskId, query, limit = 5) {
  let results = [];
  let failed = null;
  try {
    results = await searchKnowledge(api, projectId, query, limit);
  } catch (e) {
    failed = e.message;
  }
  markContextRead(projectId, taskId);
  return { results, failed };
}

export function markContextRead(projectId, taskId) {
  const s = readUserState("context") ?? {};
  const now = Date.now();
  for (const [k, at] of Object.entries(s)) if (now - Date.parse(at) > FRESH_MS) delete s[k];
  s[`${projectId}:${taskId}`] = new Date(now).toISOString();
  writeUserState("context", s);
}

export function contextReadRecently(projectId, taskId) {
  const at = (readUserState("context") ?? {})[`${projectId}:${taskId}`];
  return Boolean(at) && Date.now() - Date.parse(at) <= FRESH_MS;
}

/** Writes on a task (a Flow answer, a comment, a status change) need its context read first. */
export function requireContext(projectId, taskId, ref) {
  if (contextReadRecently(projectId, taskId)) return;
  throw new CliError(`read ${ref} first: ferris task ${ref} shows the task, its comments and what the project knows about it`);
}
