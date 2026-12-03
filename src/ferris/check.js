// ferris check: the session-start check. It gathers what the local project-state knows (from watch.py check --raw)
// and what the workspace's Ferris link knows (from the cache the remote part keeps), ranks it, and gives the agent
// at most one question; everything else goes in as plain facts. Code decides what to raise; the agent only words it.
//
//   ferris check [--format claude|codex|cursor]   the session-start hook (fast: local files and the cache only)
//   ferris check --remote                          refresh the Ferris part (Claude Code: an async hook; its findings
//                                                  arrive with the next turn. Codex and Cursor: started in the
//                                                  background by the check, read by the next session)
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { hookInstalled } from "../agents.js";
import { resolveApi } from "../auth/session.js";
import { findStateHome, scriptsSkillDir } from "../paths.js";
import { findPython, scriptEnv } from "../python.js";
import { callTool, listOf, rest } from "./client.js";
import { disagreements, fetchBrief, projectOf, readMap, recentUpdates, unsyncedFiles } from "./commands.js";
import { markContextRead, searchKnowledge } from "./knowledge.js";
import { briefOpenedToday, briefScope, briefsReadyUntold, myActor, updateBriefScope, readCache, readLink, readUserState, signedIn, writeCache, writeUserState } from "./workspace.js";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "ferris.js");
const FRESH_MS = 10 * 60 * 1000; // background refresh at most every 10 minutes
const LISTEN_MS = 3 * 60 * 1000; // while the user is writing messages: what changed in Ferris, every 3 minutes
const TASKS_MS = 10 * 60 * 1000; // the project's task list (numbers, titles, statuses) at most every 10 minutes
const KNOWLEDGE_BUDGET_MS = 1500; // how long a message may wait for the project knowledge of the tasks it names
const today = () => new Date().toLocaleDateString("en-CA");

function readStdin() {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** The local half: watch.py check --raw with the same hook input. */
function localFindings(fmt, input) {
  try {
    const py = findPython({ required: false });
    if (!py) return null;
    const script = path.join(scriptsSkillDir(), "scripts", "watch.py");
    const r = spawnSync(py.cmd, [script, "check", "--raw", "--format", fmt], { input, encoding: "utf8", env: scriptEnv(), timeout: 20000 });
    return r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : null;
  } catch {
    return null;
  }
}

const WAITING = new Set(["client_question", "mention"]);
// Raised items are remembered per person (one file for all workspaces), so the same org-wide item is not raised again
// in another folder. Items that belong to one workspace (its documents, its deliverables) carry the workspace in id.
const raisedKey = (kind, id) => `${today()}:${kind}:${id}`;
const here = () => findStateHome() ?? "";

/**
 * Rank what is known and return {question, facts}. Pure: takes the findings, returns text. One question at most;
 * each raised item is remembered for the day so it is not asked again.
 */
export function decide({ local, ferris, link, signed, raised = {} }) {
  const cands = [];
  // 1. waiting on the user now (Ferris): client questions and mentions in the linked project (or org), as ONE item,
  //    raised again only when something new arrives
  const seen = new Set();
  const waiting = (ferris?.updates ?? [])
    .filter((u) => WAITING.has(u.type) && (!link?.project_id || u.project_id === link.project_id))
    .filter((u) => !seen.has(u.task_id) && seen.add(u.task_id))
    .sort((a, b) => (a.type === "client_question" ? 0 : 1) - (b.type === "client_question" ? 0 : 1));
  if (waiting.length) {
    const say = (u) => `${u.type === "client_question" ? "a client is waiting on" : "you were mentioned in"} T-${u.task_number} "${u.title}" (${u.project_name ?? ""})${u.url ? ` ${u.url}` : ""}`;
    const head = waiting.length === 1 ? "One thing in Ferris is waiting on the user" : `${waiting.length} things in Ferris are waiting on the user`;
    cands.push({
      rank: 1,
      keys: waiting.map((u) => raisedKey("wait", u.task_id)),
      ask: `${head}: ${waiting.slice(0, 3).map(say).join("; ")}${waiting.length > 3 ? `; and ${waiting.length - 3} more (ferris updates)` : ""}. Mention ${waiting.length === 1 ? "it" : "them"} briefly at the start of your reply.`,
      fact: `${head} (${waiting.map((u) => `T-${u.task_number}`).join(", ")}).`,
    });
  }
  // 2. local state and Ferris disagree on a mapped deliverable
  for (const d of ferris?.disagreements ?? []) {
    cands.push({ rank: 2, keys: [raisedKey("diff", `${here()}:${d.deliverable}`)], ask: `Local project state and Ferris disagree on ${d.deliverable} "${d.title}": local says ${d.local} (as of ${d.as_of}), the Ferris epic "${d.epic_title}" is ${d.ferris}. Offer to check which is right; change nothing without the user's answer.`, fact: `Local state and Ferris differ on ${d.deliverable} (${d.local} vs ${d.ferris}).` });
  }
  // 3. local documents waiting, update due
  // an auto-update workspace keeps its instruction even when something else is the question
  for (const d of local?.due ?? []) cands.push({ rank: 3, keys: [raisedKey("due", d.ws)], ask: d.line, fact: d.mode === "auto" ? d.line : d.fact });
  // 4. today's brief not opened (signed in, server offers it)
  const orgId = link?.organization_id;
  if (signed && orgId && ferris?.brief?.supported && !ferris?.brief?.opened_today) {
    // a project workspace is offered its project's part of the day; an org-only one the whole day
    const of = link.project_id ? `${link.project_name} (its part of the user's day)` : link.organization_name;
    cands.push({ rank: 4, keys: [raisedKey("brief", briefScope(orgId, link.project_id))], ask: `The user's Ferris daily brief for ${of} has not been opened today. Ask once, briefly, whether they want it; if yes, run \`ferris brief\` (in the background when you can) and present it. \`ferris brief --all\` is the whole day across projects.`, fact: `Today's Ferris brief for ${of} is available (\`ferris brief\`).` });
  }
  // 5. a linked local project has changes Ferris does not have
  for (const s of ferris?.unsynced ?? []) cands.push({ rank: 5, keys: [raisedKey("sync", `${here()}:${s.slug}`)], ask: `Local project ${s.slug} has updates Ferris does not have yet. Offer \`ferris sync ${s.slug}\`.`, fact: `${s.slug} has changes not synced to Ferris.` });

  cands.sort((a, b) => a.rank - b.rank);
  // a candidate counts as raised when every part of it was raised today (a new waiting item makes it new again)
  const q = cands.find((c) => !c.keys.every((k) => raised[k]));
  const facts = cands.filter((c) => c !== q).map((c) => c.fact);
  // project context: quiet facts the agent can use when asked
  if (link?.project_id && ferris?.next?.length) facts.push(`Your next steps in ${link.project_name}: ${ferris.next.map((n) => `T-${n.task_number ?? "?"} ${n.title}${n.reason ? ` (${n.reason})` : ""}`).join("; ")}.`);
  if (link) facts.unshift(`This workspace is linked to Ferris: ${link.project_name ? `${link.project_name} (${link.organization_name})` : `${link.organization_name} (whole organization)`}.`);
  return { question: q ?? null, facts };
}

function emit(fmt, { lines, watchPaths, event = "SessionStart" }) {
  if (fmt === "cursor") {
    if (lines.length) process.stdout.write(JSON.stringify({ additional_context: lines.join("\n") }) + "\n");
    return;
  }
  const hso = { hookEventName: event };
  if (lines.length) hso.additionalContext = lines.join("\n");
  if (watchPaths?.length && fmt === "claude" && !process.env.CURSOR_PROJECT_DIR) hso.watchPaths = watchPaths;
  if (Object.keys(hso).length > 1) process.stdout.write(JSON.stringify({ hookSpecificOutput: hso }) + "\n");
}

function render(decision) {
  const lines = [];
  // a local project-state line keeps its own prefix, which the project-state skill looks for
  if (decision.question) lines.push(decision.question.ask.startsWith("[project-state]") ? decision.question.ask : `[ferris] ${decision.question.ask}`);
  if (decision.facts.length) lines.push(`[ferris] For reference (bring up only if relevant): ${decision.facts.join(" ")}`);
  return lines;
}

/** Remember a raised question for the day, and that this session already got its one question. */
function rememberRaised(keys, sessionId) {
  if (!keys?.length) return;
  const r = readUserState("raised") ?? {};
  for (const k of Object.keys(r)) if (!k.startsWith(today())) delete r[k];
  for (const k of keys) r[k] = true;
  if (sessionId) r[`${today()}:session:${sessionId}`] = true;
  writeUserState("raised", r);
}

const askedThisSession = (sessionId) => Boolean(sessionId && (readUserState("raised") ?? {})[`${today()}:session:${sessionId}`]);

/** Start `ferris check --remote` detached, unless the cache is fresh. */
function refreshInBackground(cache, maxAge = FRESH_MS) {
  if (cache?.fetched_at && Date.now() - Date.parse(cache.fetched_at) < maxAge) return;
  // one at a time: a refresh on a slow server can outlast several messages
  const started = readCache("refreshing")?.at;
  if (started && Date.now() - Date.parse(started) < 2 * 60 * 1000) return;
  writeCache("refreshing", { at: new Date().toISOString() });
  try {
    const p = spawn(process.execPath, [BIN, "check", "--remote", "--quiet"], { detached: true, stdio: "ignore", env: process.env, cwd: process.cwd() });
    p.unref();
  } catch {}
}

/** Local projects with a Ferris project (their own link, or the workspace's): [{slug, project}]. */
function linkedLocalProjects(link) {
  const home = findStateHome();
  if (!home) return [];
  try {
    return fs
      .readdirSync(path.join(home, "projects"))
      .map((slug) => ({ slug, project: projectOf(slug, link) }))
      .filter((x) => x.project);
  } catch {
    return [];
  }
}

/** The linked project's tasks by number, with who holds them, for the task references in messages. At most every
 * TASKS_MS; kept in .ferris/cache/tasks.json. */
async function refreshTasks(api, link) {
  const old = readCache("tasks");
  if (old?.project_id === link.project_id && old.fetched_at && Date.now() - Date.parse(old.fetched_at) < TASKS_MS) return;
  const all = [];
  for (let offset = 0; offset < 5000; offset += 200) {
    const page = listOf(await rest(api, `/projects/${link.project_id}/tasks`, { query: { limit: 200, offset } }), "tasks");
    all.push(...page);
    if (page.length < 200) break;
  }
  const actors = listOf(await rest(api, `/projects/${link.project_id}/actors`).catch(() => []), "actors");
  const name = Object.fromEntries(actors.map((a) => [a.actor_id, a.display_name]));
  const you = actors.find((a) => a.is_you)?.actor_id;
  const byNumber = {};
  for (const t of all) {
    if (t.task_number == null) continue;
    const holders = (t.assignees || []).map((a) => a.actor_id);
    byNumber[t.task_number] = {
      id: t.id,
      title: t.title,
      status: t.status,
      due_date: t.due_date ?? null,
      priority: t.priority ?? null,
      holders: holders.map((id) => name[id] ?? null).filter(Boolean),
      yours: Boolean(you && holders.includes(you)),
    };
  }
  writeCache("tasks", { fetched_at: new Date().toISOString(), project_id: link.project_id, tasks: byNumber });
}

/** The Ferris half: fetch, compare and cache. Never throws. */
export async function remoteFindings(link, api, cred) {
  const out = { fetched_at: new Date().toISOString(), link_key: `${link.organization_id}:${link.project_id ?? ""}`, updates: [], next: [], disagreements: [], unsynced: [], brief: {}, failed: [] };
  const tasks = [];
  tasks.push(
    recentUpdates(api, { days: 2, limit: 50, projectId: link.project_id, orgId: link.organization_id })
      .then((b) => (out.updates = (b?.updates ?? []).slice(0, 30)))
      .catch(() => out.failed.push("updates")),
  );
  if (link.project_id) {
    tasks.push(
      (async () => {
        // REST ranks for the caller by default on newer servers; older ones need the MCP tool and the actor
        let na = await rest(api, `/projects/${link.project_id}/next-actions`).catch(() => null);
        if (!na || na.error) {
          const me = await myActor(api, link.project_id, cred.user_id);
          if (!me) return;
          na = await callTool(api, "get_next_actions", { project_id: link.project_id, actor_id: me });
        }
        out.next = [...(na?.focus ?? []), ...(na?.continue ?? [])].slice(0, 3).map((n) => ({ task_id: n.task_id, task_number: n.task_number, title: n.title, reason: n.reason }));
      })().catch(() => out.failed.push("next")),
    );
  }
  tasks.push(
    (async () => {
      // each local project against its own Ferris project's epics
      const mapped = linkedLocalProjects(link).filter((x) => readMap(x.slug)?.map?.length && readMap(x.slug)?.ferris_project_id === x.project.id);
      const byProject = {};
      for (const x of mapped) {
        byProject[x.project.id] ??= Object.fromEntries(listOf(await rest(api, `/projects/${x.project.id}/epics`), "epics").map((e) => [e.id, e]));
        out.disagreements.push(...disagreements(x.slug, byProject[x.project.id]).map((d) => ({ ...d, slug: x.slug, project_name: x.project.name })));
      }
    })().catch(() => out.failed.push("disagreements")),
  );
  if (link.project_id) tasks.push(refreshTasks(api, link).catch(() => {}));
  const known = readCache("ferris")?.brief;
  tasks.push(
    (async () => {
      // whether the server offers the brief: probed at most once a day, read-only (no pin, no prep)
      if (known?.checked === today()) {
        out.brief.supported = known.supported;
      } else {
        try {
          await fetchBrief(api, link.organization_id, { prep: false });
          out.brief.supported = true;
        } catch (e) {
          out.brief.supported = e.unsupported ? false : Boolean(known?.supported);
        }
      }
      out.brief.checked = today();
    })(),
  );
  await Promise.all(tasks);
  out.brief.opened_today = briefOpenedToday(link.organization_id, link.project_id);
  return out;
}

export async function runCheck(args) {
  const fmt = (args.includes("--format") ? args[args.indexOf("--format") + 1] : "claude") || "claude";
  const remote = args.includes("--remote");
  const prompt = args.includes("--prompt");
  const quiet = args.includes("--quiet");
  const input = readStdin();
  let hook = {};
  try {
    hook = input ? JSON.parse(input) : {};
  } catch {}
  try {
    const proj = process.env.CURSOR_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || hook.cwd;
    if (proj && fs.existsSync(proj)) process.chdir(proj);
  } catch {}
  try {
    // Cursor also runs Claude Code hooks; with our native Cursor hook present, that copy stays quiet (as watch.py does)
    if (!prompt && !remote && fmt !== "cursor" && process.env.CURSOR_PROJECT_DIR && findStateHome() && hookInstalled("cursor")) return 0;
    const link = findStateHome() ? readLink() : null;
    const api = link?.api ? resolveApi(link.api) : null;
    const s = api ? signedIn(api) : null;

    if (prompt) {
      // searches run only on a token that needs no renewal, so exiting never cuts a renewal short
      const fresh = Boolean(s && s.cred.expires_at - 120 > Date.now() / 1000);
      if (link?.organization_id) await onPrompt({ fmt, hook, link, api, signed: Boolean(s), fresh });
      // the agent waits for this process: a knowledge search past its budget must not keep it alive
      await new Promise((r) => process.stdout.write("", r));
      process.exit(0);
    }

    if (remote) {
      // async hook (Claude Code) or background refresh: fetch, cache, and say only what is new
      if (!link || !s) return 0;
      const before = readCache("ferris");
      const now = await remoteFindings(link, api, s.cred);
      // Ferris down for a moment, or the sign-in gone: keep what the last good refresh found, and try again soon
      if (now.failed.includes("updates") && (now.failed.includes("next") || !link.project_id)) return 0;
      // a part that failed keeps its last good value; with none for this link yet, the next message tries again
      if (now.failed.includes("updates") && before?.link_key !== now.link_key) return 0;
      if (before?.link_key === now.link_key) {
    // a copied part keeps the time it was last fetched, and is dropped once that is over 6 hours old
    for (const k of now.failed) {
      const at = before.part_at?.[k] ?? before.fetched_at;
      if (Date.now() - Date.parse(at) < 6 * 3600e3) {
        now[k] = before[k] ?? [];
        (now.part_at ??= {})[k] = at;
      }
    }
  }
      writeCache("ferris", now);
      if (quiet) return 0;
      const usableBefore = before?.link_key === now.link_key && Date.now() - Date.parse(before.fetched_at) < 6 * 3600e3;
      const seen = new Set((usableBefore ? before.updates : []).map((u) => `${u.type}:${u.task_id}`));
      const fresh = { ...now, updates: now.updates.filter((u) => !seen.has(`${u.type}:${u.task_id}`)) };
      const d = decide({ local: null, ferris: fresh, link, signed: true, raised: readUserState("raised") ?? {} });
      // something waiting on the user (ranks 1-2) always comes through; otherwise only when the session start
      // asked nothing yet, so a session never gets two questions
      if (d.question && (d.question.rank <= 2 || (d.question.rank === 4 && !askedThisSession(hook.session_id)))) {
        rememberRaised(d.question.keys, hook.session_id);
        // what was raised here is not repeated as news; the rest reaches the next message
        markHeard(fresh.updates.filter((u) => WAITING.has(u.type)));
        emit(fmt, { lines: render(d) });
      } else if (fresh.next.length && !(usableBefore && before.next?.length)) {
        emit(fmt, { lines: render({ question: null, facts: d.facts }) });
      }
      return 0;
    }

    const local = localFindings(fmt, input);
    if (local?.source === "compact") {
      emit(fmt, { lines: local.compact || [], watchPaths: local.watchPaths });
      return 0;
    }
    if (!s) {
      // not signed in: the local reminder exactly as the plain check gives it
      emit(fmt, { lines: (local?.due ?? []).map((d) => d.line), watchPaths: local?.watchPaths });
      return 0;
    }
    const cache = link ? readCache("ferris") : null;
    // a cache from an earlier day may raise what was answered since; the async refresh brings a new one
    const usable = cache && cache.link_key === `${link.organization_id}:${link.project_id ?? ""}` && Date.now() - Date.parse(cache.fetched_at) < 6 * 3600e3 ? cache : null;
    if (s && link && fmt !== "claude") refreshInBackground(cache); // Claude Code has its own async --remote hook
    const ferris = s && link ? { ...(usable ?? {}) } : null;
    if (ferris) {
      ferris.brief = { ...(usable?.brief ?? {}), opened_today: briefOpenedToday(link.organization_id, link.project_id) };
      ferris.unsynced = linkedLocalProjects(link)
        .filter(({ slug, project }) => {
          const m = readMap(slug);
          return m?.ferris_project_id === project.id && m.uploaded && Object.keys(m.uploaded).length && unsyncedFiles(slug)?.length;
        })
        .map(({ slug }) => ({ slug }));
    }
    const startup = !hook.source || hook.source === "startup";
    const d = startup
      ? decide({ local, ferris, link, signed: Boolean(s), raised: readUserState("raised") ?? {} })
      : { question: null, facts: [] };
    if (d.question) rememberRaised(d.question.keys, hook.session_id);
    if (startup && usable?.updates) markHeard(usable.updates.filter((u) => WAITING.has(u.type)));
    emit(fmt, { lines: render(d), watchPaths: local?.watchPaths });
  } catch {
    // a session start must never fail because of ferris
  }
  // the agent waits for the --prompt hook: a stuck request must not keep it alive
  if (prompt) process.exit(0);
  return 0;
}


// ---- while the user works: each message (UserPromptSubmit) hears what changed in Ferris, gets the tasks it names, and
// is offered a sync when the linked local project has documents Ferris does not. Local files first; the only network
// call that can delay a message is the knowledge search for the tasks it names, capped at KNOWLEDGE_BUDGET_MS.

const updateKey = (u) => `${u.type}:${u.task_id ?? ""}:${u.date ?? ""}:${u.reason ?? ""}`;

function markHeard(updates) {
  const h = readCache("heard") ?? {};
  const keys = new Set(h.keys ?? []);
  for (const u of updates ?? []) keys.add(updateKey(u));
  writeCache("heard", { keys: [...keys].slice(-500) });
}

const SAY = {
  client_question: (u) => `a client asked on T-${u.task_number} "${u.title}"`,
  mention: (u) => `you were mentioned on T-${u.task_number} "${u.title}"`,
  comment: (u) => `new comment on T-${u.task_number} "${u.title}"`,
  assigned: (u) => `you were given T-${u.task_number} "${u.title}"`,
  unblocked: (u) => `T-${u.task_number} "${u.title}" is no longer blocked`,
};
const say = (u) => (SAY[u.type] ?? ((x) => `${String(x.type).replace(/_/g, " ")}: T-${x.task_number} "${x.title}"`))(u) + (u.reason && !SAY[u.type] ? ` (${u.reason})` : "");

/** New updates since the session start or the last message, for this workspace's project; the current task first. */
export function newsLine(updates, link, heardKeys, current) {
  const fresh = (updates ?? [])
    .filter((u) => !link.project_id || u.project_id === link.project_id)
    .filter((u) => !heardKeys.has(updateKey(u)));
  if (!fresh.length) return { line: null, fresh };
  const rank = (u) => (u.task_number === current ? 0 : WAITING.has(u.type) ? 1 : 2);
  const sorted = [...fresh].sort((a, b) => rank(a) - rank(b));
  const parts = sorted.slice(0, 4).map((u) => say(u) + (u.task_number === current ? " (the task you are on)" : ""));
  const more = sorted.length > 4 ? `; and ${sorted.length - 4} more (ferris updates)` : "";
  return {
    line: `[ferris] New in Ferris since the last message: ${parts.join("; ")}${more}. Mention it briefly only if it matters to what the user is doing; change nothing because of it.`,
    fresh,
  };
}

// T-12, t12, task 12, task #12. Bare numbers are not task references.
const REF = /\b(?:t-?(\d{1,6})|task\s+#?(\d{1,6}))\b(?!\.\w)/gi;

export function taskRefs(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(REF)) {
    const n = Number(m[1] ?? m[2]);
    if (!out.includes(n)) out.push(n);
  }
  return out.slice(0, 3);
}

function withTimeout(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("timeout")), ms)))]).finally(() => clearTimeout(timer));
}

async function taskLines(refs, link, api, signed) {
  const cache = readCache("tasks");
  if (!cache || cache.project_id !== link.project_id) return [];
  const asOf = new Date(cache.fetched_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const found = refs.map((n) => ({ n, t: cache.tasks?.[n] }));
  // knowledge for every named task at once, within one budget
  const knowledge = await Promise.all(
    found.map(({ t }) =>
      t && signed
        ? withTimeout(searchKnowledge(api, link.project_id, t.title, 3), KNOWLEDGE_BUDGET_MS).then((r) => ({ ok: true, r }), () => ({ ok: false }))
        : Promise.resolve({ ok: false }),
    ),
  );
  const lines = [];
  found.forEach(({ n, t }, i) => {
    if (!t) {
      lines.push(`[ferris] T-${n} is not in ${link.project_name}'s task list as of ${asOf}; it may be cancelled, an issue, or newer (\`ferris task T-${n}\` reads it).`);
      return;
    }
    const facts = [String(t.status ?? "").replace(/_/g, " "), t.yours ? "yours" : t.holders?.length ? `held by ${t.holders.join(", ")}` : null, t.due_date ? `due ${String(t.due_date).slice(0, 10)}` : null, t.priority].filter(Boolean);
    let line = `[ferris] T-${n} "${t.title}" in ${link.project_name}: ${facts.join(" · ")}.`;
    const k = knowledge[i];
    if (k.ok) {
      markContextRead(link.project_id, t.id);
      line += k.r.length
        ? ` What the project knows: ${k.r.map((x) => `${String(x.text).replace(/\s+/g, " ").slice(0, 220)}${x.title ? ` (${x.title})` : ""}`).join(" | ")}`
        : " The project's knowledge has nothing on it.";
    } else line += ` Run \`ferris task T-${n}\` for its comments and what the project knows before acting on it.`;
    lines.push(line);
  });
  return lines;
}

/** Linked local projects whose documents Ferris does not have yet, offered once per new set. */
function syncLines(link) {
  const offered = readCache("sync-offered") ?? {};
  const lines = [];
  for (const { slug, project } of linkedLocalProjects(link)) {
    const files = unsyncedFiles(slug, { evenIfNeverSynced: true, projectId: project.id }) ?? [];
    if (!files.length) continue;
    const sig = files.map((f) => `${f.path}:${f.sha1}`).sort().join("|");
    if (offered[slug] === sig) continue;
    offered[slug] = sig;
    lines.push(`[ferris] ${files.length} document${files.length === 1 ? "" : "s"} in local project ${slug} ${files.length === 1 ? "is" : "are"} not in Ferris (${project.name}) yet, so Ferris's knowledge and search do not have ${files.length === 1 ? "it" : "them"}. After answering, offer \`ferris sync ${slug}\` (show \`--dry-run\` first); upload nothing without a yes.`);
  }
  if (lines.length) writeCache("sync-offered", offered);
  return lines;
}

async function onPrompt({ fmt, hook, link, api, signed, fresh }) {
  const lines = [];
  // a brief the user saw half-written has finished since (this workspace's scopes only)
  const ready = briefsReadyUntold(link.organization_id).filter((r) => !r.project_id || r.project_id === link.project_id);
  if (ready.length) {
    for (const r of ready) updateBriefScope(link.organization_id, r.project_id, { told: true });
    const all = ready.some((r) => !r.project_id) && !ready.some((r) => r.project_id);
    lines.push(`[ferris] Today's brief, which was still being written when you showed it, is finished. After answering the user's message, run \`ferris brief --no-prep${all ? " --all" : ""}\` and tell them in a line or two what the finished version adds (new moves, quick calls, or the headline). Do not repeat what they already saw.`);
  }
  if (signed) {
    const cache = readCache("ferris");
    // listening: what the last background refresh found; start the next one if this one is getting old
    refreshInBackground(cache, LISTEN_MS);
    if (cache?.link_key === `${link.organization_id}:${link.project_id ?? ""}`) {
      const heard = new Set(readCache("heard")?.keys ?? []);
      const current = readCache("current")?.task_number;
      const news = newsLine(cache.updates, link, heard, current);
      if (news.line) {
        lines.push(news.line);
        markHeard(news.fresh);
      }
    }
  }
  if (link.project_id) {
    const refs = taskRefs(hook.prompt);
    if (refs.length) lines.push(...(await taskLines(refs, link, api, fresh)));
  }
  if (signed) lines.push(...syncLines(link));
  if (lines.length) emit(fmt, { event: "UserPromptSubmit", lines });
}
