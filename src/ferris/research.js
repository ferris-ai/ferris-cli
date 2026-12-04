// ferris research: one question asked of everything Ferris knows for this project (its meetings, documents and notes,
// the software banks it uses and, with --org, the organization's knowledge), grouped by source. ferris forecast: the
// schedule forecast, and what-ifs run against it without changing the plan.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { info, line, ui, warn } from "../ui.js";
import { listOf, rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { arg, cmd, printJson, printNext, step } from "./next.js";
import { orgIdFor } from "./people.js";
import { projectFor } from "./task.js";
import { readCache, readLink, writeCache } from "./workspace.js";
import { days, fmtDate, knowledgeParts, wrap } from "./format.js";

export const RESEARCH_HELP = `ferris research <query> [--org] [--bank NAME]... [--limit N] [--project NAME] [--json]
  Search the project (meetings, documents, notes), every software bank it uses (or the --bank ones) and, with --org,
  the organization's knowledge. Results are grouped by source with where each came from. A source that fails is
  reported in its group; the others still answer.
ferris forecast [--what-if "T-148 lands a week late"] [--project NAME] [--json]
  The schedule forecast: likely (P50) and fairly sure (P80) finish dates and the odds of making each date. --what-if
  runs the question against the forecast and shows before and after. Nothing in the plan changes.`;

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

// ---- forecast

// odds come as on_time_probability (0 to 1); a what-if row has before_ and after_ ones. Rows from the plan alone,
// before the first forecast, have none.
const pct = (p) => (typeof p === "number" ? `${Math.round(p * 100)}%` : null);
const low = (p) => typeof p === "number" && p < 0.5;
const day = (d) => fmtDate(d) || "?";
const nameOf = (x) => x.title ?? x.deliverable_id ?? "";

function forecastLines(f) {
  const out = [];
  if (f.finish) {
    const odds = pct(f.on_time_probability);
    out.push(`  ${ui.bold("Finish")}  likely ${day(f.finish.p50_date)} · fairly sure ${day(f.finish.p80_date)}${f.target_date ? ` · target ${day(f.target_date)}` : ""}${odds ? ` · ${odds} on time` : ""}`);
  } else if (f.all_done) {
    out.push(`  ${ui.bold("Finish")}  everything is done`);
  } else if (f.target_date || f.projected_finish) {
    out.push(`  ${ui.bold("Finish")}  ${f.projected_finish ? `projected ${day(f.projected_finish)}` : ""}${f.target_date ? ` · target ${day(f.target_date)}` : ""}${f.days_late > 0 ? ` · ${days(f.days_late)} late` : ""}`);
  }
  const items = f.milestones ?? f.deliverables ?? [];
  if (items.length) {
    out.push("");
    out.push(`  ${ui.bold("Deliverables")}`);
    for (const m of items) {
      // a deliverable with no tasks yet is estimated from its size alone: its odds would only look certain
      const odds = m.placeholder ? null : pct(m.on_time_probability);
      const dates = [m.due_date ? `due ${day(m.due_date)}` : null, m.p50_date ? `likely ${day(m.p50_date)}` : null, m.p80_date ? `fairly sure ${day(m.p80_date)}` : null, odds ? `${odds} on time` : null, m.placeholder ? "no tasks yet, so a rough guess" : null].filter(Boolean);
      out.push(`    ${nameOf(m)}`);
      out.push(`      ${!m.placeholder && low(m.on_time_probability) ? ui.warn(dates.join(" · ")) : ui.dim(dates.join(" · "))}`);
    }
  }
  if (f.drivers?.length) {
    out.push("");
    out.push(`  ${ui.bold("What moves the date most")}`);
    for (const d of f.drivers.slice(0, 5)) {
      // a deliverable with no tasks yet stands in as "placeholder:<deliverable id>"
      const stand = String(d.task_id ?? "").startsWith("placeholder:") ? items.find((m) => m.deliverable_id === d.task_id.slice(12)) : null;
      const what = d.task_number ? `${ui.dim(`T-${d.task_number}`.padEnd(7))} ${d.title ?? ""}` : stand ? `${ui.dim("·".padEnd(7))} ${nameOf(stand)} ${ui.dim("(no tasks yet)")}` : `${ui.dim("?".padEnd(7))} ${d.title ?? "a task"}`;
      out.push(`    ${what}${d.days_saved_at_p80 ? ui.dim(`  ${days(d.days_saved_at_p80)} sooner if it goes to plan`) : ""}`);
    }
  }
  return out;
}

function whatIfLines(r) {
  const out = [];
  if (r.clarifying_question) out.push(`  ${ui.warn("?")} Ferris needs to know more: ${r.clarifying_question}`);
  if (r.before || r.after) {
    const side = (x) => (x ? `likely ${day(x.p50_date)} · fairly sure ${day(x.p80_date)}${pct(x.on_time_probability) ? ` · ${pct(x.on_time_probability)} on time` : ""}` : "?");
    out.push(`  ${ui.bold("Before")}  ${side(r.before)}`);
    out.push(`  ${ui.bold("After")}   ${side(r.after)}`);
  }
  const items = r.milestones ?? r.deliverables ?? [];
  const moved = items.filter((m) => m.before_p80_date !== m.after_p80_date || m.before_on_time_probability !== m.after_on_time_probability);
  if (moved.length) {
    out.push("");
    out.push(`  ${ui.bold("Deliverables that move")}`);
    for (const m of moved) {
      const b = pct(m.before_on_time_probability);
      const a = pct(m.after_on_time_probability);
      out.push(`    ${nameOf(m)}  ${ui.dim(`${day(m.before_p80_date)} → ${day(m.after_p80_date)}${b || a ? ` · ${b ?? "?"} → ${a ?? "?"} on time` : ""}`)}`);
    }
  }
  if (r.unmatched_events?.length) out.push(`  ${ui.warn("!")} ${r.unmatched_events.length} part(s) of the question touch no open work`);
  return out;
}

export async function runForecast(args) {
  const { values } = parseArgs({
    args,
    options: { "what-if": { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(RESEARCH_HELP), 0;
  const question = values["what-if"]?.trim();
  if (values["what-if"] !== undefined && !question) throw new CliError('--what-if takes a question: --what-if "Sam is away next week"');
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);

  if (question) {
    // a what-if can take Ferris 45 seconds or more
    const r = await rest(api, `/projects/${project.id}/forecast/what-if`, { method: "POST", body: { question: question.slice(0, 500) }, timeoutMs: 90 * 1000 });
    const next = [step(cmd("forecast"), "the forecast as it stands"), step(cmd("forecast", "--what-if", '"..."'), "try another what-if")];
    if (values.json) return printJson({ project, question, result: r, plan_changed: false }, next);
    line("");
    line(`  ${ui.bold(project.name)} ${ui.dim(`· what if ${question}`)}`);
    line("");
    for (const l of whatIfLines(r)) line(l);
    line("");
    info("A simulation: nothing in the plan changed");
    line("");
    printNext(next);
    return 0;
  }

  const f = await rest(api, `/projects/${project.id}/forecast`);
  const items = f?.milestones ?? f?.deliverables ?? [];
  const risky = items.filter((m) => low(m.on_time_probability));
  const driver = (f?.drivers ?? [])[0];
  const next = [
    ...risky.slice(0, 2).map((m) => step(cmd("deliverable", arg(nameOf(m))), `${pct(m.on_time_probability)} on time: what is left on it`)),
    driver?.task_number ? step(cmd("task", `T-${driver.task_number}`), "moves the date most") : null,
    driver?.task_number ? step(cmd("forecast", "--what-if", arg(`T-${driver.task_number} lands a week late`)), "how much it matters") : null,
  ];
  if (values.json) return printJson({ project, forecast: f }, next);
  line("");
  line(`  ${ui.bold(project.name)} ${ui.dim(`· forecast${f?.as_of ? ` as of ${day(f.as_of)}` : ""}${f?.stale ? " · the plan changed since; Ferris is updating it" : ""}`)}`);
  line("");
  for (const l of forecastLines(f)) line(l);
  line("");
  printNext(next);
  return 0;
}
