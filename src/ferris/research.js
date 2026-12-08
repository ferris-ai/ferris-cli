// ferris research: one question asked of everything Ferris knows for this project (its meetings, documents and notes,
// the software banks it uses and, with --org, the organization's knowledge), grouped by source.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { info, line, ui, warn } from "../ui.js";
import { listOf, rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { orgIdFor } from "./people.js";
import { projectFor } from "./task.js";
import { readCache, readLink, writeCache } from "./workspace.js";
import { knowledgeParts, wrap } from "./format.js";

export const RESEARCH_HELP = `ferris research <query> [--org] [--bank NAME]... [--limit N] [--project NAME] [--json]
  Search the project (meetings, documents, notes), every software bank it uses (or the --bank ones) and, with --org,
  the organization's knowledge. Results are grouped by source with where each came from. A source that fails is
  reported in its group; the others still answer.`;

// result rows are {title, source_url, text}; the server leaves out rows with no text
const sourceOf = (r) => r.title || r.source_url || null;

async function group(source, label, fn) {
  try {
    const body = await fn();
    return { source, label, results: listOf(body, "results"), error: null };
  } catch (e) {
    return { source, label, results: [], error: e.message };
  }
}

export async function runResearch(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      org: { type: "boolean" }, bank: { type: "string", multiple: true }, limit: { type: "string" },
      project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const query = positionals.join(" ").trim();
  if (values.help || !query) return line(RESEARCH_HELP), values.help ? 0 : 1;
  const limit = Math.min(50, Math.max(1, Number(values.limit) || 5));
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const q = query.slice(0, 2000);

  // the banks: the ones asked for (named as the project's list names them, when it can be read), or every enabled
  // one. The list is kept for an hour, so the bank searches start with the others; otherwise it is read alongside
  // them and each bank search starts once it is in.
  let bankError = null;
  const kept = readCache("banks");
  const keptBanks = kept?.project_id === project.id && Date.now() - Date.parse(kept.at) < 3600e3 && Array.isArray(kept.banks) && kept.banks.length ? kept.banks : null; // an empty list is read again: a bank may be turned on any time
  const bankGroups = (keptBanks ? Promise.resolve(keptBanks) : rest(api, `/projects/${project.id}/software-banks`).then((b) => listOf(b, "banks")).then((banks) => (writeCache("banks", { project_id: project.id, at: new Date().toISOString(), banks: banks.map((x) => ({ name: x.name, display_name: x.display_name ?? null })) }), banks)))
    .catch((e) => {
      bankError = e.message;
      return [];
    })
    .then((known) => {
      const banks = values.bank?.length
        ? values.bank.map((b) => known.find((x) => [x.name, x.display_name].some((n) => String(n ?? "").toLowerCase() === b.toLowerCase())) ?? { name: b, display_name: b })
        : known;
      if (values.bank?.length) bankError = null;
      return Promise.all(banks.map((b) => group(`bank:${b.name}`, b.display_name ?? b.name, () => rest(api, `/projects/${project.id}/software-context`, { query: { query: q, bank: b.name, limit } }))));
    });
  const projectGroup = group("project", project.name, () => rest(api, `/projects/${project.id}/context`, { query: { query: q, limit } }));
  const tasks = [projectGroup, bankGroups];
  if (values.org) {
    const label = readLink()?.organization_name ?? "Organization";
    tasks.push(group("organization", label, async () => rest(api, `/organizations/${await orgIdFor(api, project)}/context`, { query: { query: q, limit } })));
  }
  const groups = (await Promise.all(tasks)).flat();
  if (bankError) groups.push({ source: "banks", label: "Software banks", results: [], error: bankError });

  const failed = groups.filter((g) => g.error);
  const total = groups.reduce((n, g) => n + g.results.length, 0);
  const next = [
    !values.org ? step(cmd("research", arg(query), "--org"), "the organization's knowledge too") : null,
    total === 0 ? step(cmd("research", '"..."'), "nothing found: try other words") : null,
    step(cmd("tasks"), "the project's open tasks, to act on what you found"),
  ];
  const allFailed = failed.length === groups.length;
  if (values.json) {
    printJson({ query, project, groups }, next);
    if (allFailed) throw new CliError("every source failed; see groups");
    return 0;
  }

  line("");
  for (const g of groups) {
    const kind = g.source === "project" ? "Project" : g.source === "organization" ? "Organization" : g.source === "banks" ? "" : "Software";
    line(`  ${ui.bold(kind ? `${kind}: ${g.label}` : g.label)} ${ui.dim(g.error ? "" : String(g.results.length))}`);
    if (g.error) {
      warn(`could not search it: ${g.error}`);
    } else if (!g.results.length) {
      info("Nothing found");
    }
    for (const r of g.results) {
      const k = knowledgeParts(r);
      const src = [k.note, k.when, k.file ?? sourceOf(r)].filter(Boolean).join(" · ");
      line(wrap(`· ${k.fact.length > 280 ? `${k.fact.slice(0, 277)}…` : k.fact}`, 4));
      if (src) line(ui.dim(wrap(src, 6)));
    }
    line("");
  }
  if (allFailed) throw new CliError("every source failed; see above");
  printNext(next);
  return 0;
}
