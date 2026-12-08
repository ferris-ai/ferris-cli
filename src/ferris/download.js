// ferris download: save a task's attachments, or the project's published files, to this machine. Ferris hands out a
// short-lived link for each file (the same one its MCP tools give an agent); the file is fetched from that link with no
// sign-in, so the Ferris token never goes to the file host.
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { info, line, ok, ui } from "../ui.js";
import { callTool, listOf, rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { projectFor, taskId } from "./task.js";
import { readLink } from "./workspace.js";
import { fmtDate } from "./format.js";

export const DOWNLOAD_HELP = `ferris download <T-123> [FILE]... [--all] [--out DIR] [--force] [--project NAME] [--json]
  A task's attachments: reference files, drafts (their latest saved version) and published files. With no FILE it
  lists them, numbered. FILE is a number from that list, a file name or an attachment id; --all saves every one.
ferris download artifact [NAME]... [--format EXT] [--out DIR] [--force] [--project NAME] [--json]
  The project's published files (deliverables and other generated documents). With no NAME it lists the latest 50.
  NAME is a number from that list, a name or an id.
Files are saved in the current folder, or --out DIR. An existing file is not replaced unless --force.`;

const KINDS = { input_file: "file", draft_artifact: "draft", promoted_artifact: "published" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A file name that stays inside the target folder: no path parts, no control characters. */
export function safeName(name, fallback = "download") {
  const base = String(name ?? "").replace(/\\/g, "/").split("/").pop().replace(/[\x00-\x1f\x7f]/g, "").trim();
  return !base || base === "." || base === ".." ? fallback : base;
}

function fmtSize(n) {
  if (!Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Each ref (a 1-based number, an id, or a name) → one item, refusing anything unknown or ambiguous. */
export function pick(items, refs, names) {
  return refs.map((ref) => {
    const r = String(ref).trim();
    if (/^\d+$/.test(r)) {
      const hit = items[Number(r) - 1];
      if (!hit) throw new CliError(`there is no file ${r} (${items.length} in the list)`);
      return hit;
    }
    if (UUID.test(r)) {
      const hit = items.find((x) => x.id === r);
      if (!hit) throw new CliError(`no file with id ${r}`);
      return hit;
    }
    const lower = r.toLowerCase();
    const hits = items.filter((x) => names(x).some((n) => n && String(n).toLowerCase() === lower));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new CliError(`"${r}" matches ${hits.length} files; use its number from the list`);
    throw new CliError(`no file named "${r}"; run the command without it to see the list`);
  });
}

/** Fetch a download link into dir/name: written to a .part file first, so a failed download leaves nothing behind. */
async function save(url, dest) {
  let res;
  try {
    res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(10 * 60 * 1000) });
  } catch (e) {
    throw new CliError(`could not download ${path.basename(dest)} (${e.cause?.code ?? e.message})`);
  }
  if (!res.ok || !res.body) {
    const text = (await res.text().catch(() => "")).trim();
    const why = text && !text.startsWith("<") ? `: ${text.slice(0, 200)}` : "";
    throw new CliError(`could not download ${path.basename(dest)} (${res.status})${why}`);
  }
  // a hidden name of its own: never someone's file, and not mistaken for the finished one
  const part = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.${Date.now()}.part`);
  try {
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part, { mode: 0o600 }));
    fs.renameSync(part, dest);
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw new CliError(`could not save ${path.basename(dest)} (${e.code ?? e.message})`);
  }
  return fs.statSync(dest).size;
}

/** Where each picked file goes: names made safe and unique within this run; existing files refused unless force. */
function destinations(picked, dir, force) {
  const used = new Set();
  return picked.map(({ name }) => {
    let n = safeName(name);
    const ext = path.extname(n);
    for (let i = 2; used.has(n.toLowerCase()); i++) n = `${path.basename(safeName(name), ext)} (${i})${ext}`;
    used.add(n.toLowerCase());
    const dest = path.join(dir, n);
    if (fs.existsSync(dest) && !force) throw new CliError(`${dest} already exists; pass --force to replace it`);
    return dest;
  });
}

async function saveAll(picked, values, linkFor) {
  const dir = path.resolve(values.out ?? ".");
  fs.mkdirSync(dir, { recursive: true });
  const saved = [];
  try {
    const dests = destinations(picked, dir, values.force);
    for (const [i, p] of picked.entries()) {
      const link = await linkFor(p.item);
      if (!link?.url) throw new CliError(`Ferris gave no download link for ${p.name}`);
      const bytes = await save(link.url, dests[i]);
      saved.push({ id: p.item.id, filename: path.basename(dests[i]), path: dests[i], bytes });
      if (!values.json) ok(`Saved ${path.relative(process.cwd(), dests[i]) || dests[i]} ${ui.dim(`(${fmtSize(bytes)})`)}`);
    }
  } catch (e) {
    // what did land on disk is still reported, so a script knows which files it has
    if (values.json) line(JSON.stringify({ files: saved, error: e.message }, null, 1));
    throw e;
  }
  if (values.json) line(JSON.stringify({ files: saved }, null, 1));
  return 0;
}

/**
 * A task's attachments, as list_task_attachments gives them. The lists use the REST routes; download links stay on
 * the MCP tools, which record the link as made by this OAuth client (the REST routes don't pass it on yet).
 */
export async function taskAttachments(api, projectId, id) {
  return listOf(await rest(api, `/projects/${projectId}/tasks/${id}/attachments`), "attachments");
}

/**
 * Who approved a draft in Flow, and whether it was saved again since. Nothing when no one approved it (a task
 * closed with Approve and close records no approval), for other files, or from a server that doesn't send it.
 */
export function draftReview(a, names = new Map()) {
  const approval = a.type === "draft_artifact" && a.version != null ? a.approval : null;
  if (!approval) return "";
  const who = names.get(approval.by_actor_id);
  const by = who ? ` by ${who}` : "";
  return approval.version === a.version ? ` · approved${by}` : ` · v${a.version} saved after v${approval.version} was approved${by}`;
}

/** The numbered attachment lines `ferris task` and `ferris download` print. */
export function printAttachments(items, ref, names = new Map()) {
  items.forEach((a, i) => {
    const kind = KINDS[a.type] ?? a.type ?? "";
    const label = a.label && a.label !== a.filename ? ` · ${a.label}` : "";
    line(`  ${String(i + 1).padStart(3)}  ${a.filename ?? a.label ?? a.id}  ${ui.dim(`${kind}${label}${draftReview(a, names)}${a.created_at ? ` · ${fmtDate(a.created_at)}` : ""}`)}`);
  });
  if (items.length) info(`ferris download ${ref} <number> saves one; --all saves them all`);
}

export async function runDownload(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      all: { type: "boolean" }, out: { type: "string" }, force: { type: "boolean" }, format: { type: "string" },
      project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || !positionals[0]) return line(DOWNLOAD_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const [first, ...refs] = positionals;

  if (first.toLowerCase() === "artifact" || first.toLowerCase() === "artifacts") {
    const query = { limit: 50, ...(values.format ? { format: values.format.replace(/^\./, "").toLowerCase() } : {}) };
    const items = listOf(await rest(api, `/projects/${project.id}/artifacts`, { query }), "artifacts");
    if (!refs.length && !values.all) {
      if (values.json) return line(JSON.stringify({ artifacts: items }, null, 1)), 0;
      if (!items.length) return info(`No published files in ${project.name}`), 0;
      line("");
      items.forEach((a, i) => line(`  ${String(i + 1).padStart(3)}  ${a.filename || a.name}  ${ui.dim([a.name !== a.filename ? a.name : null, fmtSize(a.size), fmtDate(a.updated_at ?? a.created_at)].filter(Boolean).join(" · "))}`));
      line("");
      info("ferris download artifact <number> saves one");
      return 0;
    }
    const picked = (values.all ? items : pick(items, refs, (a) => [a.name, a.filename])).map((item) => ({ item, name: item.filename || item.name }));
    if (!picked.length) return values.json ? line(JSON.stringify({ files: [] })) : info(`No published files in ${project.name}`), 0;
    return saveAll(picked, values, (a) => callTool(api, "get_artifact_download_url", { project_id: project.id, artifact_id: a.id, expires_in_minutes: 5 }));
  }

  const id = await taskId(api, project, first);
  const ref = UUID.test(first) ? first : `T-${String(first).replace(/^t-?/i, "")}`;
  const items = await taskAttachments(api, project.id, id);
  if (!refs.length && !values.all) {
    if (values.json) return line(JSON.stringify({ attachments: items }, null, 1)), 0;
    if (!items.length) return info(`${ref} has no attachments`), 0;
    // the approver's name, only when a draft has an approval to name
    const people = items.some((a) => a.approval) ? await rest(api, `/projects/${project.id}/actors`).catch(() => ({})) : {};
    line("");
    printAttachments(items, ref, new Map(listOf(people, "actors").map((a) => [a.actor_id, a.display_name])));
    line("");
    return 0;
  }
  const picked = (values.all ? items : pick(items, refs, (a) => [a.filename, a.label])).map((item) => ({ item, name: item.filename || item.label }));
  if (!picked.length) return values.json ? line(JSON.stringify({ files: [] })) : info(`${ref} has no attachments`), 0;
  return saveAll(picked, values, (a) => callTool(api, "get_attachment_download_url", { project_id: project.id, task_id: id, attachment_id: a.id, expires_in_minutes: 5 }));
}
