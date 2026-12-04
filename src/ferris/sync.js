// ferris sync: send a local project-state project's source documents to its Ferris project, so Ferris builds its own
// state from them. The source folders are scanned directly (not the local update manifest), so a file counts as soon
// as it lands. What was sent is kept per local project in .ferris/projects/<slug>/link.json:
//   uploaded: { path: { sha1, size, mtime_ms, document_id, at, existing? } }   sent (or found in Ferris by name)
//   skipped:  { path: { size, mtime_ms, reason } }                             refused by Ferris; tried again once it changes
// A file sent before that changed since replaces its document. The workspace's link says whether documents go up on
// their own (auto_sync, asked once at ferris link or ferris project new); the hooks then send them in the background.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CliError, projectsDir } from "../paths.js";
import { confirm, info, line, ok, spin, ui, warn } from "../ui.js";
import { localProjects, needSignIn, projectOf, readMap, writeMap } from "./commands.js";
import { readCache, readLink, writeCache, writeLink } from "./workspace.js";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "ferris.js");
export const MAX_BYTES = 20 * 1024 * 1024; // the most Ferris takes
const RUNNING_MS = 3 * 60 * 60 * 1000; // a background sync's process still alive after this is taken as a reused pid
const STARTING_MS = 60 * 1000; // a sync the hooks just started, before its process says so
const STOPPED_MS = 30 * 60 * 1000; // after a sign-in or network stop, the hooks wait this long before trying again

export const SYNC_HELP = `ferris sync [local-project] [--yes] [--dry-run]
  Send the local project's source documents to its Ferris project, so Ferris builds its own state from them. New
  files go up; a file sent before that changed since replaces its document. What was sent is remembered in
  .ferris/projects/<slug>/link.json. Files Ferris refuses (over 20 MB, say) are reported once and tried again only
  after they change. A sign-in or network failure stops the run; the next sync carries on where it stopped.
  Unless the workspace sends documents automatically (ferris link --sync on), it lists the files and asks first
  (they may be client documents); --yes skips the question.`;

// ---- what is in the source folders

const ignored = (name) => name.startsWith(".") || name.startsWith("~$");
const SKIP_DIRS = new Set([".git", "node_modules"]);

function sourceFolders(slug) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(projectsDir(), slug, "config.json"), "utf8"));
    return (Array.isArray(cfg.sources) ? cfg.sources : [])
      .filter((s) => s?.type === "folder" && s.path)
      .map((s) => path.resolve(String(s.path).replace(/^~(?=$|\/)/, os.homedir())));
  } catch {
    return [];
  }
}

/** Every regular file under the local project's source folders: [{path, size, mtime_ms}]. */
export function scanSources(slug) {
  const out = [];
  const stack = sourceFolders(slug);
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (ignored(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(p);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(p);
          out.push({ path: p, size: st.size, mtime_ms: Math.trunc(st.mtimeMs) });
        } catch {}
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const sha1Of = (file) => crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex");
const same = (rec, f) => rec && rec.size === f.size && rec.mtime_ms === f.mtime_ms;

/** The local project's record of sent files, for this Ferris project: files sent to another one do not count. */
function recordFor(slug, project) {
  const m = readMap(slug) ?? {};
  if (m.ferris_project_id && m.ferris_project_id !== project.id) {
    // re-linked: the deliverable pairs and the sent files belonged to the old project; its own link stays
    return { ...(m.linked_locally ? { linked_locally: true } : {}), ferris_project_id: project.id, ferris_project_name: project.name, uploaded: {}, skipped: {} };
  }
  return { ...m, ferris_project_id: project.id, ferris_project_name: project.name, uploaded: m.uploaded ?? {}, skipped: m.skipped ?? {} };
}

/**
 * What a sync would send. `todo`: new files; `changed`: files sent before that changed (they replace their document);
 * `oversized`: new or changed files over 20 MB, reported once. Reads a file only when its size or time changed, and
 * with `hash: false` (the hooks) never: a changed size or time counts as changed. Saves the record when a file was
 * only touched (same content), so it is not read again.
 */
export function syncPlan(slug, project, { hash = true } = {}) {
  const m = recordFor(slug, project);
  const todo = [];
  const changed = [];
  const oversized = [];
  const touched = {};
  for (const f of scanSources(slug)) {
    const rec = m.uploaded[f.path];
    if (same(rec, f)) continue;
    if (same(m.skipped[f.path], f)) continue; // refused before and not changed since
    if (f.size > MAX_BYTES) {
      oversized.push(f);
      continue;
    }
    if (rec && !hash) {
      // a record from before sizes and times were kept is taken as unchanged until a sync reads it
      if (rec.size != null) changed.push({ ...f, document_id: rec.document_id ?? null });
      continue;
    }
    if (rec) {
      let sha1;
      try {
        sha1 = sha1Of(f.path);
      } catch {
        continue;
      }
      if (sha1 === rec.sha1) {
        m.uploaded[f.path] = touched[f.path] = { ...rec, size: f.size, mtime_ms: f.mtime_ms };
      } else changed.push({ ...f, sha1, document_id: rec.document_id ?? null });
      continue;
    }
    todo.push(f);
  }
  if (Object.keys(touched).length) {
    // only the touched entries, into the record as it is now: a background sync may have saved files meanwhile
    const now = readMap(slug);
    if (now?.ferris_project_id === project.id) writeMap(slug, { ...now, uploaded: { ...(now.uploaded ?? {}), ...touched } });
  }
  return { record: m, todo, changed, oversized };
}

/** New and changed files of a local project, for its Ferris project. Local only. */
export function unsyncedFiles(slug, project, opts) {
  const { todo, changed } = syncPlan(slug, project, opts);
  return [...todo, ...changed];
}

/** Local projects that belong to a Ferris project (their own link, or the workspace's): [{slug, project}]. */
export function linkedLocals(link = readLink()) {
  return localProjects()
    .map((slug) => ({ slug, project: projectOf(slug, link) }))
    .filter((x) => x.project);
}

// ---- sending

async function uploadDocument(api, projectId, file, { replace, kickoff } = {}) {
  const { apiRequest } = await import("../auth/session.js");
  const form = new FormData();
  form.append("project_id", projectId);
  if (replace) form.append("replace_document_id", replace);
  if (kickoff) form.append("kickoff", "true");
  form.append("file", fs.openAsBlob ? await fs.openAsBlob(file) : new Blob([fs.readFileSync(file)]), path.basename(file));
  return apiRequest(api, "/ferris/v1/documents", { method: "POST", body: form, timeoutMs: 10 * 60 * 1000 });
}

// a sign-in, access or network failure: every later file would fail the same way
const stops = (e) => e.status === 401 || e.status === 403 || !e.status;
const docId = (r) => r?.id ?? r?.document_id ?? r?.document?.id ?? null;

/**
 * Send one local project's new and changed files. Saves after each file, so an interrupted sync resumes. Never asks.
 * Returns {slug, project, sent, replaced, existing, refused, failed, outside_kickoff, stopped}.
 */
export async function sendLocal(api, slug, project, { kickoff = false, progress = null, plan = syncPlan(slug, project) } = {}) {
  const { record: m, todo, changed, oversized } = plan;
  const report = { slug, project: project.name, sent: [], replaced: [], existing: [], refused: [], failed: [], outside_kickoff: [], stopped: null };
  // Saves merge this run's files into the record as it is now, so a link map, link --local or unlink --local made
  // meanwhile is kept. A record that moved to another project stops the run.
  const mine = { uploaded: {}, skipped: {}, cleared: new Set() };
  const save = () => {
    const now = readMap(slug) ?? {};
    const was = now.ferris_project_id;
    // the record names another project: a re-link to this one goes on, a link elsewhere made meanwhile stops the run
    if (was && was !== project.id && projectOf(slug)?.id !== project.id) throw Object.assign(new Error(`${slug} was linked to another project meanwhile`), { moved: true });
    // re-linked: the old project's sent files and deliverable pairs go
    const base = was === project.id ? now : { uploaded: {}, skipped: {} };
    const skipped = { ...(base.skipped ?? {}) };
    for (const k of mine.cleared) delete skipped[k];
    writeMap(slug, { ...base, ferris_project_id: project.id, ferris_project_name: project.name, uploaded: { ...(base.uploaded ?? {}), ...mine.uploaded }, skipped: { ...skipped, ...mine.skipped } });
  };
  const put = (kind, file, rec) => {
    m[kind][file] = rec;
    mine[kind][file] = rec;
    if (kind === "uploaded") {
      delete m.skipped[file];
      mine.cleared.add(file);
    }
  };
  try {
    await sendQueue();
  } catch (e) {
    if (!e.moved) throw e;
    report.stopped = { file: slug, reason: e.message, not_sent: 0 };
  }
  return report;

  async function sendQueue() {
    for (const f of oversized) {
      put("skipped", f.path, { size: f.size, mtime_ms: f.mtime_ms, reason: "over 20 MB, the most Ferris takes" });
      report.refused.push({ file: path.basename(f.path), reason: "over 20 MB, the most Ferris takes" });
    }
    if (oversized.length) save();
    const queue = [...changed.map((f) => ({ ...f, replace: f.document_id })), ...todo];
    for (const [i, f] of queue.entries()) {
      const name = path.basename(f.path);
      const send = (opts) => (progress ? progress(`${f.replace ? "Replacing" : "Sending"} ${name} (${i + 1}/${queue.length})`, () => uploadDocument(api, project.id, f.path, opts)) : uploadDocument(api, project.id, f.path, opts));
      let sha1 = f.sha1;
      try {
        sha1 ??= sha1Of(f.path);
      } catch (e) {
        // gone since the scan, or not readable: a file that is there but can't be read is reported once
        if (fs.existsSync(f.path)) {
          put("skipped", f.path, { size: f.size, mtime_ms: f.mtime_ms, reason: `can't be read (${e.code ?? e.message})` });
          report.refused.push({ file: name, reason: `can't be read (${e.code ?? e.message})` });
          save();
        }
        continue;
      }
      let r;
      let replaced = Boolean(f.replace);
      let storedAs = null; // Ferris stored the file but its kickoff step failed
      try {
        try {
          r = await send({ replace: f.replace || undefined, kickoff });
        } catch (e) {
          // stored, but adding it to the kickoff failed on Ferris's side: the server asks to try again on that document
          storedAs = kickoff && e.status >= 500 ? uploadedAs(e) : null;
          if (storedAs) {
            replaced = Boolean(f.replace);
            r = await send({ replace: storedAs, kickoff });
          } else {
            // the document was deleted in Ferris since: send the file as a new one
            if (!(f.replace && e.status === 404)) throw e;
            replaced = false;
            r = await send({ kickoff });
          }
        }
      } catch (e) {
        const stored = uploadedAs(e) ?? storedAs;
        if (stored) {
          // the file is in Ferris but not in the kickoff (it started meanwhile, or the second try failed too)
          put("uploaded", f.path, { sha1, size: f.size, mtime_ms: f.mtime_ms, document_id: stored, at: new Date().toISOString() });
          (replaced ? report.replaced : report.sent).push(name);
          report.outside_kickoff.push({ file: name, reason: e.message });
          save();
          continue;
        }
        if (stops(e)) {
          report.stopped = { file: name, reason: e.message, not_sent: queue.length - i };
          break;
        }
        const known = String(e.message).match(/already exists as document ([0-9a-f-]{36})/i);
        // a file moved or deleted since keeps its old record: only a file still there counts
        const taken = known && Object.entries(m.uploaded).some(([p, rec]) => p !== f.path && rec?.document_id === known[1] && fs.existsSync(p));
        if (taken) {
          // another file of this project has the same name and holds that document: sending this one would replace it
          put("skipped", f.path, { size: f.size, mtime_ms: f.mtime_ms, reason: "another file in this project has the same name; rename one" });
          report.refused.push({ file: name, reason: "another file in this project has the same name; rename one" });
        } else if (known || /already exists/i.test(e.message)) {
          // Ferris already has a document of that name (added in the app, say): later changes to the file replace it
          put("uploaded", f.path, { sha1, size: f.size, mtime_ms: f.mtime_ms, document_id: known?.[1] ?? f.replace ?? null, at: new Date().toISOString(), existing: true });
          report.existing.push(name);
        } else if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
          put("skipped", f.path, { size: f.size, mtime_ms: f.mtime_ms, reason: e.message });
          report.refused.push({ file: name, reason: e.message });
        } else {
          report.failed.push({ file: name, reason: e.message }); // a server error, a timeout or too many requests: tried again next time
        }
        save();
        continue;
      }
      put("uploaded", f.path, { sha1, size: f.size, mtime_ms: f.mtime_ms, document_id: docId(r) ?? f.replace ?? null, at: new Date().toISOString() });
      (replaced ? report.replaced : report.sent).push(name);
      save();
    }
  }
}

/** The document id when Ferris stored the file but a later step (the kickoff) failed, else null. */
const uploadedAs = (e) => String(e?.message ?? "").match(/uploaded as project document ([0-9a-f-]{36})/i)?.[1] ?? null;

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Print one project's report; returns whether anything went wrong. */
function printReport(r) {
  const moved = r.sent.length + r.replaced.length;
  if (moved) ok(`${r.slug}: sent ${plural(r.sent.length, "new document")}${r.replaced.length ? ` and replaced ${r.replaced.length} that changed` : ""} in ${r.project}`);
  for (const n of r.existing) info(`${n}: Ferris already had a document with that name; later changes to the file replace it`);
  for (const x of r.refused) warn(`${x.file} not sent: ${x.reason}. It is tried again once the file changes.`);
  for (const x of r.failed) warn(`${x.file} not sent: ${x.reason}. The next sync tries it again.`);
  for (const x of r.outside_kickoff) warn(`${x.file} is in Ferris's documents but not in the kickoff: ${x.reason}`);
  if (r.stopped) warn(`Stopped at ${r.stopped.file}: ${r.stopped.reason}. ${plural(r.stopped.not_sent, "document")} not sent; the next sync carries on from there.`);
  return Boolean(r.failed.length || r.stopped);
}

/** Send every linked local project's files, with progress, as ferris link and ferris project new do after a yes. */
export async function sendAll(api, locals, { kickoff = false } = {}) {
  let bad = false;
  for (const { slug, project } of locals) {
    const r = await sendLocal(api, slug, project, { kickoff, progress: (label, fn) => spin(label, fn, { done: null }) });
    bad = printReport(r) || bad;
    if (r.stopped) break;
  }
  return !bad;
}

/** Files waiting across these local projects: [{slug, project, files}]. `hash: false` for the hooks. */
export function waiting(locals, opts) {
  return locals.map((x) => ({ ...x, files: unsyncedFiles(x.slug, x.project, opts) })).filter((x) => x.files.length);
}

/** The local projects that send on their own: the ones that belong to the workspace's own project. */
export const autoLocals = (link) => linkedLocals(link).filter((x) => x.project.id === link.project_id);

/**
 * The one question about sending documents, asked when a workspace is linked. Returns true, false, or null when
 * nobody can be asked and no --sync was given. `flag` is "on" or "off" from --sync.
 */
export async function askAutoSync(locals, project, flag, { kickoff = false, interactive = ui.interactive } = {}) {
  if (flag === "on") return true;
  if (flag === "off") return false;
  const w = waiting(locals, { hash: false });
  const n = w.reduce((k, x) => k + x.files.length, 0);
  if (!interactive) {
    if (locals.length) info(`Documents are not sent until you say so: ${ui.accent("ferris link --sync on")} sends ${n ? `the ${plural(n, "document")} waiting and ` : ""}new ones as they arrive`);
    return null;
  }
  if (!locals.length) return null;
  line("");
  if (n) {
    line(`  ${plural(n, "document")} in ${w.map((x) => ui.bold(x.slug)).join(", ")} ${n === 1 ? "is" : "are"} not in Ferris yet:`);
    const files = w.flatMap((x) => x.files);
    for (const f of files.slice(0, 8)) line(`    ${ui.dim("·")} ${path.basename(f.path)}`);
    if (files.length > 8) line(`    ${ui.dim(`… and ${files.length - 8} more`)}`);
  }
  const now = n ? (kickoff ? `the ${plural(n, "document")} above now, for its kickoff, ` : `the ${plural(n, "document")} above now `) : "";
  return confirm(`Send ${now}and new or changed documents to ${project.name} as they arrive? (They may be client documents.)`);
}

// ---- ferris sync

export async function runSync(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { yes: { type: "boolean", short: "y" }, "dry-run": { type: "boolean" }, auto: { type: "boolean" }, api: { type: "string" } } });
  const link = readLink();
  if (values.auto) return runAuto(link, values.api);
  const locals = localProjects();
  const slug = positionals[0] ?? (locals.length === 1 ? locals[0] : null);
  if (!slug || !locals.includes(slug)) throw new CliError(locals.length ? `name the local project: ${locals.join(", ")}` : "no local project-state project in this workspace");
  const project = projectOf(slug, link);
  if (!project) throw new CliError(`link ${slug} to a Ferris project first: ferris link (or ferris link --local ${slug} --project NAME)`);
  const { api } = needSignIn(values.api ?? link?.api);
  const plan = syncPlan(slug, project);
  const { todo, changed, oversized } = plan;
  line("");
  for (const f of oversized) warn(`${path.basename(f.path)} is over 20 MB, the most Ferris takes; it is not sent`);
  if (!todo.length && !changed.length) {
    ok(`${slug}: Ferris has every document in ${project.name}`);
    if (oversized.length && !values["dry-run"]) await sendLocal(api, slug, project, { plan }); // records them, so they are reported once
    line("");
    return 0;
  }
  const mb = ([...todo, ...changed].reduce((n, f) => n + (f.size || 0), 0) / 1e6).toFixed(1);
  const parts = [todo.length ? plural(todo.length, "new document") : null, changed.length ? `${changed.length} changed (${changed.length === 1 ? "it replaces its" : "they replace their"} document)` : null].filter(Boolean);
  line(`  ${parts.join(" and ")} (${mb} MB) from ${ui.bold(slug)} would go to ${ui.bold(project.name)}:`);
  const list = [...changed, ...todo];
  for (const f of list.slice(0, 12)) line(`    ${ui.dim("·")} ${path.basename(f.path)}`);
  if (list.length > 12) line(`    ${ui.dim(`… and ${list.length - 12} more`)}`);
  line("");
  if (values["dry-run"]) return 0;
  // the yes given at link time covers the workspace's own project; a local project linked elsewhere still asks
  if (!values.yes && !(link?.auto_sync === true && project.id === link.project_id)) {
    const first = !Object.keys(plan.record.uploaded).length;
    if (!ui.interactive) throw new CliError(`${first ? "first sync: " : ""}confirm with --yes after checking the list above`);
    if (!(await confirm(`Send ${list.length === 1 ? "it" : "them"} to Ferris?`))) {
      info("Nothing was sent");
      return 0;
    }
  }
  const r = await sendLocal(api, slug, project, { plan, progress: (label, fn) => spin(label, fn, { done: null }) });
  const bad = printReport(r);
  if (r.sent.length || r.replaced.length) info("Ferris reads them in the background; changes show up in a few minutes");
  line("");
  return bad ? 1 : 0;
}

// ---- automatic: the hooks start `ferris sync --auto` in the background and report what it did on the next message

/** The background run: every linked local project, no questions, the result kept for the hooks to report once. */
async function runAuto(link, apiFlag) {
  const reports = [];
  try {
    if (link?.auto_sync !== true) return 0;
    const { api } = needSignIn(apiFlag ?? link.api);
    writeCache("sync-running", { at: new Date().toISOString(), pid: process.pid });
    for (const { slug, project } of autoLocals(link)) {
      let r;
      try {
        r = await sendLocal(api, slug, project);
      } catch (e) {
        // the record could not be saved, say: report it, so the hooks say so and wait before the next run
        r = { slug, project: project.name, sent: [], replaced: [], existing: [], refused: [], failed: [], outside_kickoff: [], stopped: { file: slug, reason: e.message, not_sent: 0 } };
      }
      if (r.sent.length || r.replaced.length || r.existing.length || r.refused.length || r.failed.length || r.stopped) reports.push(r);
      if (r.stopped) break;
    }
  } finally {
    if (readCache("sync-running")?.pid === process.pid) writeCache("sync-running", {}); // never another run's
  }
  if (reports.length) writeCache("sync-report", { at: new Date().toISOString(), reports, told: false });
  return 0;
}

/** A background sync is under way: its process is alive, or it was started a moment ago and has not said so yet. */
function syncRunning() {
  const r = readCache("sync-running");
  if (!r?.at) return false;
  const age = Date.now() - Date.parse(r.at);
  if (!r.pid) return age < STARTING_MS;
  try {
    process.kill(r.pid, 0); // alive: still sending, however long its uploads take
    return age < RUNNING_MS;
  } catch (e) {
    return e.code === "EPERM" && age < RUNNING_MS;
  }
}

/** Start a background sync when the workspace sends documents automatically and something is waiting. */
export function autoSync(link) {
  if (link?.auto_sync !== true) return false;
  if (syncRunning()) return false;
  // after a stop or a server error, wait a while rather than trying again on every message
  const last = readCache("sync-report");
  if (last?.reports?.some((r) => r.stopped || r.failed.length) && Date.now() - Date.parse(last.at) < STOPPED_MS) return false;
  if (!waiting(autoLocals(link), { hash: false }).length) return false;
  writeCache("sync-running", { at: new Date().toISOString() });
  try {
    const child = spawn(process.execPath, [BIN, "sync", "--auto"], { detached: true, stdio: "ignore", env: process.env, cwd: process.cwd(), windowsHide: true });
    child.on("error", () => writeCache("sync-running", {}));
    child.unref();
  } catch {
    writeCache("sync-running", {});
    return false;
  }
  return true;
}

/** What the last background sync did, once: [line]. */
export function autoSyncLines() {
  const last = readCache("sync-report");
  if (!last?.reports?.length || last.told) return [];
  writeCache("sync-report", { ...last, told: true });
  const out = [];
  for (const r of last.reports) {
    const parts = [];
    if (r.sent.length) parts.push(`sent ${r.sent.length} new (${r.sent.slice(0, 5).join(", ")}${r.sent.length > 5 ? ", …" : ""})`);
    if (r.replaced.length) parts.push(`replaced ${r.replaced.length} that changed (${r.replaced.slice(0, 5).join(", ")}${r.replaced.length > 5 ? ", …" : ""})`);
    if (r.existing.length) parts.push(`found ${r.existing.length} already in Ferris by name (${r.existing.slice(0, 3).join(", ")}), which later changes replace`);
    if (r.refused.length) parts.push(`could not send ${r.refused.map((x) => `${x.file} (${x.reason})`).join(", ")}`);
    if (r.failed.length) parts.push(`will retry ${r.failed.map((x) => x.file).join(", ")} after a server error`);
    let text = `[ferris] Documents from local project ${r.slug} to Ferris (${r.project}): ${parts.join("; ") || "nothing new"}.`;
    if (r.stopped) text += ` The sync stopped: ${r.stopped.reason}; ${plural(r.stopped.not_sent, "document")} not sent yet. It tries again in about 30 minutes, or run \`ferris sync ${r.slug}\`${/sign/i.test(r.stopped.reason) ? " after `ferris login`" : ""}.`;
    out.push(`${text} Tell the user in a line after answering; do nothing else about it.`);
  }
  return out;
}

/** Workspaces that do not send automatically: new documents offered once per new set. */
export function offerLines(link) {
  const offered = readCache("sync-offered") ?? {};
  const lines = [];
  for (const { slug, project, files } of waiting(linkedLocals(link), { hash: false })) {
    const sig = files.map((f) => `${f.path}:${f.size}:${f.mtime_ms}`).sort().join("|");
    if (offered[slug] === sig) continue;
    offered[slug] = sig;
    const n = files.length;
    lines.push(`[ferris] ${plural(n, "document")} in local project ${slug} ${n === 1 ? "is" : "are"} new or changed and not in Ferris (${project.name}) yet, so Ferris's knowledge and search do not have ${n === 1 ? "it" : "them"}. After answering, offer \`ferris sync ${slug}\` (show \`--dry-run\` first); send nothing without a yes. \`ferris link --sync on\` sends them automatically from then on.`);
  }
  if (lines.length) writeCache("sync-offered", offered);
  return lines;
}

/** Set auto_sync on the workspace's link. */
export function setAutoSync(on, apiFlag) {
  const link = readLink();
  if (!link) throw new CliError("this workspace is not linked to Ferris: ferris link");
  if (on && !link.project_id) throw new CliError("documents go to a Ferris project: link one first with ferris link --project NAME");
  if (on) needSignIn(apiFlag ?? link.api); // before saving the answer: sending needs a sign-in
  writeLink({ ...link, auto_sync: on });
  return { ...link, auto_sync: on };
}
