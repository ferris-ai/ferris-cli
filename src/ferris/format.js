// Small shared pieces of the Ferris commands' output: task statuses, dates, T-numbers and item names. Imports nothing
// from the command modules, so any of them can use it.

/** Every task status, in board order. The first five are the open ones. */
export const TASK_STATUSES = ["backlog", "pending", "in_progress", "review", "blocked", "completed", "cancelled"];
export const OPEN_TASKS = TASK_STATUSES.slice(0, 5);

/** A date as "Dec 3", or "" for none. A timestamp is shown on its local day, not its UTC one (an evening comment in
 * California is already tomorrow in UTC); a plain date is shown as it is. */
export function fmtDate(d) {
  if (!d) return "";
  const s = String(d);
  const at = /T\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s)) ? new Date(s) : new Date(`${s.slice(0, 10)}T12:00:00`);
  return at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** YYYY-MM-DD that is a real day: 2026-02-30 is not (Date.parse would roll it over to March). */
export const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/** A Date as YYYY-MM-DD in local time. */
export const localDay = (d = new Date()) => d.toLocaleDateString("en-CA");

/** in_progress → in progress */
export const statusText = (s) => String(s ?? "").replace(/_/g, " ");

/** A task's T-number as people write it, or null when it has none. */
export const tref = (t) => (t?.task_number ? `T-${t.task_number}` : null);

/** A plan item's name: deliverables and requirements have a title, milestones and workstreams a name. */
export const nameOf = (x) => x.title ?? x.name ?? "";

/** "1 day", "3 days". */
export const days = (n) => `${n} day${Math.abs(n) === 1 ? "" : "s"}`;

const width = () => Math.max(60, Math.min(process.stdout.columns || 100, 120));

/** Text wrapped to the terminal, every line indented by `indent` spaces, so long lines don't run back to column 0.
 * Off a terminal (an agent reading it) the text is left as one line per paragraph. Blank lines are kept. */
export function wrap(text, indent = 4) {
  const pad = " ".repeat(indent);
  const lines = String(text ?? "").split("\n");
  if (!process.stdout.isTTY) return lines.map((l) => (l.trim() ? pad + l.trimEnd() : "")).join("\n");
  const max = width() - indent;
  const out = [];
  for (const l of lines) {
    if (!l.trim()) {
      out.push("");
      continue;
    }
    // a list item's continuation lines line up under its text
    const lead = (l.match(/^\s*(?:[-*·]|\d+\.)\s+/) || [""])[0];
    let cur = "";
    const ws = l.match(/^\s*/)[0]; // keep the line's own indent
    for (const w of l.trim().split(/\s+/)) {
      const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
      if (cur && visible(cur) + 1 + visible(w) > max) {
        out.push(pad + cur);
        cur = " ".repeat(Math.max(lead.length, ws.length)) + w;
      } else cur = cur ? `${cur} ${w}` : ws + w;
    }
    if (cur) out.push(pad + cur);
  }
  return out.join("\n");
}

/** Markdown as a terminal shows it: **bold** stays bold (plain off a terminal), `code` and [text](url) lose their
 * marks, and a heading's #s go. */
export function plainMarkdown(text, bold = (s) => s) {
  return String(text ?? "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, (_, s) => bold(s))
    .replace(/__([^_\n]+)__/g, (_, s) => bold(s))
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\((?:[^)\s]+)\)/g, "$1");
}

/** @[actor-id] mentions written as @Name, from a map of actor id → name; an unknown id becomes "@someone". */
export const withNames = (text, names) => String(text ?? "").replace(/@\[([^\]\s]+)\]/g, (_, id) => `@${names.get(id) ?? "someone"}`);

/** A knowledge result as people read it: the fact, then its date and file. The service writes a record like
 * "fact | When: … | Involving: … | note" with the title "Document: file.md | Source: … | Type: …". */
export function knowledgeParts(r) {
  const text = String(r?.text ?? "");
  const FIELD = /^(When|Involving|Source|Type): /;
  const [head, ...rest] = text.replace(/\s+/g, " ").split(" | ");
  const title = String(r?.title ?? "");
  const file = title.match(/^Document:\s*([^|]+?)\s*(?:\||$)/)?.[1] ?? (title && !title.includes(" | ") ? title : null);
  // a fact record is "fact | When: ... | Involving: ..."; anything else (a table, a list) is shown whole
  if (!rest.some((p) => FIELD.test(p))) return { fact: text.trim(), when: null, who: null, note: null, file };
  const field = (name) => rest.find((p) => p.startsWith(`${name}: `))?.slice(name.length + 2);
  const note = rest.filter((p) => !FIELD.test(p)).join(" ");
  return { fact: head.trim(), when: field("When") ?? null, who: field("Involving") ?? null, note: note || null, file };
}
