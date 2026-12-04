// ferris invite / people add / contact add: who works on the project. An invitation brings someone into the
// organization; people add puts an organization member on the project; contact add puts a client contact on it.
import { parseArgs } from "node:util";
import { CliError } from "../paths.js";
import { info, line, ok, ui } from "../ui.js";
import { listOf, rest } from "./client.js";
import { match, needSignIn } from "./commands.js";
import { cmd, printJson, printNext, step } from "./next.js";
import { projectFor } from "./task.js";
import { projectDetails, readLink } from "./workspace.js";

const ROLES = ["member", "admin", "viewer"];

export const PEOPLE_HELP = `ferris invite <EMAIL> [--role member|admin|viewer] [--json]
  Invite someone to the linked organization. They get an email; once they accept, add them to the project.

ferris people add <NAME|EMAIL> [--project NAME] [--json]
  Put an organization member on the project.

ferris contact add "<First Last>" [--email E] [--title T] [--project NAME] [--json]
  Put a client contact on the project: one already in the client company is added, anyone else is added to the
  company and the project in one go.`;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The organization the workspace is linked to, or the project's own. */
export async function orgIdFor(api, project) {
  const link = readLink();
  if (link?.organization_id) return link.organization_id;
  if (!project) throw new CliError("link this workspace to an organization first (ferris link)");
  const id = (await projectDetails(api, project.id)).organization_id;
  if (!id) throw new CliError(`Ferris did not say which organization ${project.name} is in; run ferris link`);
  return id;
}

export async function runInvite(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { role: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || !positionals[0]) return line(PEOPLE_HELP), values.help ? 0 : 1;
  const email = positionals[0].trim();
  if (!EMAIL.test(email)) throw new CliError(`"${email}" is not an email address`);
  const role = (values.role ?? "member").toLowerCase();
  if (!ROLES.includes(role)) throw new CliError(`--role takes ${ROLES.join(", ")}`);
  const link = readLink();
  const { api } = needSignIn(values.api ?? link?.api);
  if (!link?.organization_id) throw new CliError("link this workspace to an organization first (ferris link)");
  const r = await rest(api, `/organizations/${link.organization_id}/invitations`, { method: "POST", body: { email, role } });
  const next = [link.project_id ? step(cmd("people", "add", email), "once they accept: put them on the project") : null];
  if (values.json) return printJson(r?.invitation ?? r ?? {}, next);
  ok(`Invited ${email} to ${link.organization_name ?? "the organization"} as ${role}`);
  info("They get an email; once they accept they are in the organization");
  printNext(next);
  return 0;
}

export async function runPeopleAdd(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const who = positionals.join(" ").trim();
  if (values.help || !who) return line(PEOPLE_HELP), values.help ? 0 : 1;
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const orgId = await orgIdFor(api, project);
  const [members, onProject] = await Promise.all([
    rest(api, `/organizations/${orgId}/members`, { query: { limit: 200 } }).then((b) => listOf(b, "members")),
    rest(api, `/projects/${project.id}/members`).then((b) => listOf(b, "members")),
  ]);
  const lower = who.toLowerCase();
  const m = members.find((x) => (x.email ?? "").toLowerCase() === lower) ?? match(members, who, (x) => x.name ?? x.email ?? "");
  if (!m) {
    const hint = EMAIL.test(who) ? `; invite them first: ferris invite ${who}` : " (by name or email)";
    throw new CliError(`no one in your organization matches "${who}"${hint}`);
  }
  const name = m.name ?? m.email ?? m.user_id;
  const next = [step(cmd("people"), "who is on the project now")];
  if (onProject.some((x) => x.user_id === m.user_id)) {
    if (values.json) return printJson({ ...m, already_on_project: true }, next);
    info(`${name} is already on ${project.name}`);
    printNext(next);
    return 0;
  }
  const r = await rest(api, `/projects/${project.id}/members`, { method: "POST", body: { user_id: m.user_id } });
  if (values.json) return printJson(r?.member ?? r ?? {}, next);
  ok(`Added ${name} to ${project.name}`);
  printNext(next);
  return 0;
}

/**
 * ferris contact add: a client contact belongs to the project's client company (its account). One already there, by
 * email or name, is put on the project; anyone else is added to the company and the project in one go.
 */
export async function runContact(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { email: { type: "string" }, title: { type: "string" }, project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || positionals[0] !== "add") return line(PEOPLE_HELP), values.help ? 0 : 1;
  const name = positionals.slice(1).join(" ").trim();
  if (!name) throw new CliError('who? ferris contact add "Jordan Lee" --email jordan@client.example');
  if (values.email && !EMAIL.test(values.email)) throw new CliError(`"${values.email}" is not an email address`);
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const details = await projectDetails(api, project.id);
  if (!details.account_id) throw new CliError(`${project.name} has no client company yet; set it in the app, then add contacts`);
  const contacts = listOf(await rest(api, `/accounts/${details.account_id}/contacts`, { query: { limit: 200 } }), "contacts");
  const full = (c) => c.name ?? [c.first_name, c.last_name].filter(Boolean).join(" ");
  const existing = (values.email && contacts.find((c) => (c.email ?? "").toLowerCase() === values.email.toLowerCase())) ||
    contacts.find((c) => full(c).toLowerCase() === name.toLowerCase());
  const next = [step(cmd("people"), "who is on the project now")];
  let r;
  if (existing) {
    r = await rest(api, `/projects/${project.id}/contacts`, { method: "POST", body: { account_contact_id: existing.id } });
  } else {
    const parts = name.split(/\s+/);
    if (parts.length < 2) throw new CliError("a new contact needs a first and last name");
    const body = { first_name: parts.slice(0, -1).join(" "), last_name: parts.at(-1), project_id: project.id };
    if (values.email) body.email = values.email;
    if (values.title) body.title = values.title;
    r = await rest(api, `/accounts/${details.account_id}/contacts`, { method: "POST", body });
  }
  if (values.json) return printJson({ ...(r?.contact ?? r ?? {}), existing_contact: Boolean(existing) }, next);
  ok(`${existing ? "Put" : "Added"} ${existing ? full(existing) : name} on ${project.name}${existing ? ui.dim(" (already a contact of the client)") : ""}`);
  printNext(next);
  return 0;
}
