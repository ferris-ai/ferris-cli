// ferris flow: your Flow cards in the linked project, as the Flow screen shows them, one at a time. Pressing a button
// makes the same writes as in the app, as you, but outside a Flow chat: no Ferris agent replies afterwards. When the
// app would have told the people who wait on the task, the CLI says so and shows the messages Ferris drafted for them.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { ask, choose, info, line, ok, spin, ui, warn } from "../ui.js";
import { listOf, rest } from "./client.js";
import { match, needSignIn } from "./commands.js";
import { printKnowledge, readTaskContext, requireContext } from "./knowledge.js";
import { setCurrent, taskId } from "./task.js";
import { forgetNextSteps, orgProjects, readLink } from "./workspace.js";
import { fmtDate, plainMarkdown, wrap } from "./format.js";
import { printJson } from "./next.js";

export const FLOW_HELP = `ferris flow [--list] [--project NAME] [--limit N] [--start T-123] [--wait SECONDS] [--json]
  Your Flow cards in this workspace's project: the tasks waiting on you and ready now, most worth doing first, with
  Ferris's digest of each. In a terminal it goes through them one at a time: pick a button, skip, or stop. Cards Ferris
  has not prepared yet show their plain lines; reading asks Ferris to prepare them (as opening Flow does), and in a
  terminal it waits up to --wait seconds (default 30) for them. --list shows every card at once instead of one at a
  time. --json lists the cards and waits for nothing; with --list, only each card's headline, why and buttons.
ferris flow answer <T-123|task-id> <button> [--input TEXT] [--person NAME] [--reason KEY] [--covered-by T-456]
                  [--project NAME] [--json]
  Press one button on one card, as you, after reading its task (ferris task T-123). Some buttons need --input (their
  input_label) or --person. not_needed needs --reason (already_done, covered_by_task, plans_changed, not_this_project
  or other), and covered_by_task needs --covered-by, the task that covers it. Unlike the app, no Ferris agent follows
  up; when it would have told people, the drafts it made for them are shown.`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function projectFor(api, flag) {
  const link = readLink();
  if (flag) {
    const p = match(await orgProjects(api, link?.organization_id), flag);
    if (!p) throw new CliError(`no project matches "${flag}"`);
    return { id: p.id, name: p.name };
  }
  if (link?.project_id) return { id: link.project_id, name: link.project_name };
  throw new CliError("Flow is per project: link this workspace to one (ferris link) or pass --project");
}

export async function fetchCards(api, projectId, { limit, start } = {}) {
  return rest(api, `/projects/${projectId}/flow/cards`, { query: { limit, start } });
}

const num = (c) => (c.task_number != null ? `T-${c.task_number}` : c.task_id.slice(0, 8));
const headline = (c) => c.digest?.headline || c.brief?.headline || c.title || "A task";

/** A task reference (T-406, 406 or a task id) to its card. */
function findCard(cards, ref) {
  const n = String(ref).replace(/^t-?/i, "");
  return cards.find((c) => c.task_id === ref) ?? cards.find((c) => String(c.task_number) === n) ?? null;
}

/** Where the task sits in the project's plan: workstream › deliverable, and the open milestones it counts toward. */
function planLine(plan) {
  if (!plan?.deliverable) return "";
  const place = [plan.workstream?.name, plan.deliverable.title].filter(Boolean).join(" › ");
  const milestones = (plan.milestones || [])
    .filter((m) => m.status !== "met" && m.status !== "cancelled")
    .map((m) => {
      const name = m.name || "Milestone";
      if (m.status === "missed") return `${name} missed`;
      if (m.overdue) return `${name} overdue`;
      return m.target_date ? `${name} ${fmtDate(m.target_date)}` : name;
    });
  return [place, ...milestones].join(" · ");
}

function printCard(c, i, total) {
  line("");
  line(`  ${ui.dim(`Card ${i + 1} of ${total}`)}  ${ui.accent(num(c))}  ${ui.bold(headline(c))}`);
  if (c.title && !headline(c).includes(c.title)) line(`  ${ui.dim(c.title)}`);
  const where = planLine(c.plan);
  if (where) line(wrap(ui.dim(where), 2));
  const d = c.digest;
  if (d?.sitrep) line(wrap(plainMarkdown(d.sitrep, ui.bold), 2));
  const why = d?.why_it_matters || c.brief?.why_it_matters;
  if (why) line(wrap(`${ui.dim("Why it matters:")} ${plainMarkdown(why, ui.bold)}`, 2));
  if (c.request?.text) line(wrap(`${ui.dim("Asked:")} ${c.request.text}`, 2));
  for (const a of c.approval?.actions || []) {
    line(`  ${ui.warn("•")} ${a.headline ?? ""}${a.effect ? ui.dim(` — ${a.effect}`) : ""}`);
  }
  if (c.approval?.reason) line(`  ${ui.dim("Agent's reason:")} ${c.approval.reason}`);
  if (d?.recommended?.reason) line(`  ${ui.dim("Ferris recommends:")} ${d.recommended.reason}`);
  for (const p of c.stack || []) line(`    · ${p.title}${p.effect ? ui.dim(` — ${p.effect}`) : ""}`);
  const unblocks = c.impact?.unblocks_count;
  if (unblocks) line(`  ${ui.dim(`Finishing it unblocks ${unblocks} task${unblocks === 1 ? "" : "s"}`)}`);
  if (!d) line(`  ${ui.dim("Ferris is still preparing this card's digest.")}`);
}

/** The people (and agents) a button can hand to or ask, from the project's actors. */
async function projectActors(api, projectId) {
  const actors = listOf(await rest(api, `/projects/${projectId}/actors`), "actors").filter((a) => !a.is_you);
  if (!actors.length) throw new CliError("no one else in this project to pick");
  return actors;
}

async function pickPerson(api, projectId) {
  // people only, as in the app and --person: handing a task to an agent is not offered
  const actors = (await projectActors(api, projectId)).filter((a) => a.actor_type !== "agent");
  if (!actors.length) throw new CliError("no one in this project to hand it to; add a member in the app first");
  return choose("Who?", actors.map((a) => ({ label: a.display_name ?? a.actor_id, value: a.actor_id, hint: a.actor_type ?? "" })));
}

async function personByName(api, projectId, q) {
  const people = (await projectActors(api, projectId)).filter((a) => a.actor_type !== "agent");
  const a = people.find((x) => x.actor_id === q) ?? match(people, q, (x) => x.display_name ?? "");
  if (!a) throw new CliError(`no one in this project matches "${q}"`);
  return a.actor_id;
}

const reasonKeys = (b) => b.reasons.map((r) => r.key).join(", ");

/** --reason (a key or label) and, for covered_by_task, --covered-by → reason_pick and linked_task_id. */
async function reasonFlags(api, project, b, values) {
  if (!values.reason) throw new CliError(`${b.key} needs --reason: ${reasonKeys(b)}`);
  const q = values.reason.toLowerCase();
  const r = b.reasons.find((x) => x.key === q || x.label?.toLowerCase() === q);
  if (!r) throw new CliError(`--reason must be one of: ${reasonKeys(b)}`);
  if (r.key !== "covered_by_task") return { reason_pick: r.key };
  if (!values["covered-by"]) throw new CliError("covered_by_task needs --covered-by: the task that covers this one");
  return { reason_pick: r.key, linked_task_id: await taskId(api, project, values["covered-by"]) };
}

/** In a terminal: why it's not needed, and for covered_by_task which task covers it. Null when the person backs out. */
async function pickReason(api, project, b) {
  const r = await choose("Why isn't it needed?", b.reasons.map((x) => ({ label: x.label, value: x, hint: "" })));
  if (r.key !== "covered_by_task") return { reason_pick: r.key };
  const ref = await ask("Which task covers it? (T-number)");
  if (!ref) return null;
  return { reason_pick: r.key, linked_task_id: await taskId(api, project, ref) };
}

export async function answerCard(api, projectId, taskId, body) {
  const r = await rest(api, `/projects/${projectId}/flow/cards/${taskId}/answer`, { method: "POST", body });
  forgetNextSteps();
  return r;
}

// Flow buttons that start or end the user's own work on a task.
const STARTS = new Set(["start"]);
const ENDS = new Set(["mark_done", "not_needed", "hand_to", "not_for_me"]);

function trackCurrent(projectId, card, button, r) {
  if (r?.status !== "applied") return;
  if (STARTS.has(button)) setCurrent(projectId, { id: card.task_id, task_number: card.task_number, title: card.title }, "in_progress");
  else if (ENDS.has(button)) setCurrent(projectId, { id: card.task_id }, "done");
}

function printResult(r) {
  if (r.status === "applied") ok(r.summary || "Done");
  else if (r.status === "already_handled") info(r.summary || "This task no longer waits on you");
  else if (r.status === "already_answering") info(r.summary || "This answer is already being applied; read the card again in a moment");
  else warn(`${r.summary || "Not applied"}${r.failed?.error ? ` · ${r.failed.error}` : ""}`);
  if (r.others_not_told) {
    warn("In the app Ferris would now tell the people who wait on this. From the CLI nobody was told.");
    for (const m of r.drafted_messages || []) {
      const via = [m.channel, m.where].filter(Boolean).join(" ");
      line(`    ${ui.dim(`To ${m.to ?? "?"}${via ? ` (${via})` : ""}:`)} ${m.subject ? `${m.subject} — ` : ""}${m.text}`);
    }
  }
}

/** How a button is named to an agent: its key, or its quoted label for the "option" buttons that share one key. */
const buttonName = (b) => (b.key === "option" ? JSON.stringify(b.label ?? "option") : b.key);

async function runAnswer(api, project, args, values) {
  const [ref, button] = args;
  if (!ref || !button) throw new CliError("usage: ferris flow answer <T-123|task-id> <button> [--input TEXT] [--person NAME]");
  const cards = (await fetchCards(api, project.id, { limit: 50 })).items || [];
  const card = findCard(cards, ref);
  if (!card) throw new CliError(`${ref} is not one of your Flow cards in ${project.name}`);
  const buttons = card.buttons || [];
  const want = String(button).toLowerCase();
  const byKey = buttons.filter((x) => x.key?.toLowerCase() === want);
  const b = buttons.find((x) => x.label?.toLowerCase() === want) ?? (byKey.length === 1 ? byKey[0] : null);
  if (!b) throw new CliError(`${num(card)} has no "${button}" button; it has: ${buttons.map(buttonName).join(", ")}`);
  if (b.input_label && !values.input) throw new CliError(`${b.key} needs --input: ${b.input_label}`);
  if (b.needs_person && !values.person) throw new CliError(`${b.key} needs --person`);
  requireContext(project.id, card.task_id, num(card));
  const body = {
    button: b.key,
    ...(b.key === "option" ? { input: b.label } : values.input ? { input: values.input } : {}),
    ...(values.person ? { person_actor_id: await personByName(api, project.id, values.person) } : {}),
  };
  if (b.reasons?.length) Object.assign(body, await reasonFlags(api, project, b, values));
  const r = await answerCard(api, project.id, card.task_id, body);
  trackCurrent(project.id, card, b.key, r);
  const code = ["applied", "already_handled", "already_answering"].includes(r.status) ? 0 : 1;
  if (values.json) return line(JSON.stringify(r, null, 1)), code;
  printResult(r);
  line("");
  return code;
}

export async function runFlow(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string" }, limit: { type: "string" }, start: { type: "string" }, wait: { type: "string" },
      input: { type: "string" }, person: { type: "string" }, reason: { type: "string" }, "covered-by": { type: "string" },
      json: { type: "boolean" }, list: { type: "boolean" }, api: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return line(FLOW_HELP), 0;
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  const project = await projectFor(api, values.project);
  if (positionals[0] === "answer") return runAnswer(api, project, positionals.slice(1), values);
  if (positionals.length) throw new CliError(`unknown flow command "${positionals[0]}" · ferris flow --help`);

  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 50)) throw new CliError("--limit takes a number from 1 to 50");
  if (values.wait !== undefined && !(Number(values.wait) >= 0)) throw new CliError("--wait takes a number of seconds");
  let startId;
  if (values.start) {
    const all = (await fetchCards(api, project.id, { limit: 50 })).items || [];
    startId = findCard(all, values.start)?.task_id;
    if (!startId) throw new CliError(`${values.start} is not one of your Flow cards in ${project.name}`);
  }
  const read = () => fetchCards(api, project.id, { limit, start: startId });
  let r = values.json ? await read() : await spin(`Reading your Flow in ${project.name}`, read, { done: null });
  if (values.json && values.list) {
    const short = (c) => ({
      ref: num(c), task_id: c.task_id, headline: headline(c), title: c.title ?? null,
      why: c.digest?.why_it_matters || c.brief?.why_it_matters || null, asked: c.request?.text ?? null,
      recommended: c.digest?.recommended?.button ?? null, buttons: (c.buttons || []).map((b) => b.key),
    });
    return printJson({ cards: (r.items || []).map(short), more: r.more ?? 0, preparing: r.preparing ?? 0, paused: r.paused ?? false });
  }
  if (values.json) return line(JSON.stringify(r, null, 1)), 0;

  const waitS = Math.max(0, Number(values.wait ?? 30));
  if (r.preparing && ui.interactive && waitS > 0) {
    const until = Date.now() + waitS * 1000;
    r = await spin(`Ferris is preparing ${r.preparing} card${r.preparing === 1 ? "" : "s"}`, async () => {
      let cur = r;
      while (cur.preparing && Date.now() < until) {
        await sleep(Number(process.env.FERRIS_FLOW_POLL_MS) || 5000);
        cur = await read();
      }
      return cur;
    }, { done: null, minMs: 0 });
  }

  const cards = r.items || [];
  line("");
  line(`  ${ui.accent("●")} ${ui.bold(`Flow · ${project.name}`)}  ${ui.dim(`${cards.length} card${cards.length === 1 ? "" : "s"}${r.more ? `, ${r.more} more after these` : ""}${r.finish ? ` · finish ${fmtDate(r.finish)}` : ""}`)}`);
  if (r.paused) info("This project is paused: only decisions and questions are shown");
  if (!cards.length) {
    info("Nothing waits on you here right now");
    line("");
    return 0;
  }
  if (!ui.interactive || values.list) {
    // piped, run by an agent or asked for: the list, and how to answer
    for (const [i, c] of cards.entries()) {
      printCard(c, i, cards.length);
      const rec = c.digest?.recommended?.button;
      line(`  ${ui.dim("Buttons:")} ${(c.buttons || []).map((b) => `${buttonName(b)}${b.key === rec ? "*" : ""}${b.input_label ? ` (needs --input: ${b.input_label})` : ""}${b.needs_person ? " (needs --person)" : ""}${b.reasons?.length ? ` (needs --reason: ${reasonKeys(b)})` : ""}`).join(", ")}`);
    }
    line("");
    info(`Before answering, read the card's task: ${ui.accent("ferris task <T-number>")} · then ${ui.accent("ferris flow answer <T-number> <button>")}${r.preparing ? ` · ${r.preparing} still being prepared` : ""}`);
    line("");
    return 0;
  }

  let answered = 0;
  for (const [i, c] of cards.entries()) {
    printCard(c, i, cards.length);
    const k = await readTaskContext(api, project.id, c.task_id, c.title || headline(c), 3);
    if (!k.failed) printKnowledge(k.results, { max: 3 });
    const rec = c.digest?.recommended?.button;
    const options = [
      ...(c.buttons || []).map((b) => ({ label: b.label ?? b.key, value: b, hint: b.key === rec ? "Ferris recommends" : b.outcome ?? "" })),
      { label: "Skip", value: "skip", hint: "next card" },
      { label: "Stop", value: "stop", hint: "" },
    ];
    const recIndex = Math.max(0, options.findIndex((o) => o.value?.key === rec));
    line("");
    const b = await choose("What do you want to do?", options, { fallback: recIndex });
    if (b === "stop") break;
    if (b === "skip") continue;
    const body = { button: b.key };
    if (b.key === "option") body.input = b.label;
    else if (b.input_label) {
      const draft = c.digest?.input_drafts?.[b.key];
      const text = await ask(b.input_label, draft ? { fallback: draft, hint: "Enter keeps Ferris's draft" } : {});
      if (!text) {
        info("Skipped: that button needs an answer");
        continue;
      }
      body.input = text;
    }
    if (b.needs_person) body.person_actor_id = await pickPerson(api, project.id);
    if (b.reasons?.length) {
      const picked = await pickReason(api, project, b);
      if (!picked) {
        info("Skipped: covered_by_task needs the task that covers it");
        continue;
      }
      Object.assign(body, picked);
    }
    const res = await spin("Applying", () => answerCard(api, project.id, c.task_id, body), { done: null });
    printResult(res);
    trackCurrent(project.id, c, b.key, res);
    if (res.status === "applied") answered++;
  }
  line("");
  if (answered) ok(`${answered} card${answered === 1 ? "" : "s"} answered`);
  if (r.more) info(`${r.more} more wait after these · ${ui.accent("ferris flow")} again for the next round`);
  line("");
  return 0;
}
