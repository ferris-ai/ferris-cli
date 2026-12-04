// ferris project goal / new: the project's goal (its description), and a new draft project linked to this workspace.
// The kickoff of a new project is confirmed in the app.
import path from "node:path";
import { parseArgs } from "node:util";
import { openBrowser } from "../auth/oauth.js";
import { CliError, workspaceRoot } from "../paths.js";
import { info, line, ok, ui, warn } from "../ui.js";
import { listOf, rest } from "./client.js";
import { match, needSignIn, pickOrg } from "./commands.js";
import { cmd, printJson, printNext, step } from "./next.js";
import { projectFor } from "./task.js";
import { indexWorkspace, projectDetails, readLink, writeLink } from "./workspace.js";

export const PROJECT_HELP = `ferris project goal ["<text>"] [--project NAME] [--json]
  No text: the project's goal. With text: replace it, as you.
ferris project new <NAME> [--client ACCOUNT] [--description TEXT] [--org NAME] [--sync on|off] [--no-browser] [--json]
  Create a draft project, link this workspace to it and open it in the app, where its kickoff is confirmed.
  --client is the client company by name (one the organization already has). When the workspace has local projects,
  it asks once whether to send their documents: a yes sends them now as the kickoff's files (the app reads them before
  setting the project up), then new and changed ones as they arrive. Off a terminal, --sync on or off answers it.`;

export async function runProject(args) {
  const [sub, ...rest_] = args;
  if (sub === "goal") return runGoal(rest_);
  if (sub === "new") return runNew(rest_);
  line(PROJECT_HELP);
  return sub === "--help" || sub === "-h" ? 0 : 1;
}

async function runGoal(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return line(PROJECT_HELP), 0;
  const text = positionals.join(" ").trim();
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const next = [step(cmd("deps"), "how the plan meets the goal"), step(cmd("changes", "--kind", "project"), "how the goal changed")];
  if (!text) {
    const goal = (await projectDetails(api, project.id)).description ?? null;
    const steps = goal ? next : [step(cmd("project", "goal", '"..."'), "set the goal")];
    if (values.json) return printJson({ project, goal }, steps);
    line("");
    line(`  ${ui.bold(project.name)} ${ui.dim("· goal")}`);
    if (goal) for (const l of String(goal).split("\n")) line(`  ${l}`);
    else info("No goal yet");
    line("");
    printNext(steps);
    return 0;
  }
  const r = await rest(api, `/projects/${project.id}`, { method: "PATCH", body: { description: text } });
  if (values.json) return printJson(r?.project ?? r ?? {}, next);
  ok(`${project.name}: goal set, as you`);
  printNext(next);
  return 0;
}

async function runNew(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      client: { type: "string" }, description: { type: "string" }, org: { type: "string" }, sync: { type: "string" }, "no-browser": { type: "boolean" },
      json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const name = positionals.join(" ").trim();
  if (values.help || !name) return line(PROJECT_HELP), values.help ? 0 : 1;
  if (values.sync && !["on", "off"].includes(values.sync)) throw new CliError("--sync takes on or off");
  const link = readLink();
  const { api, cred } = needSignIn(values.api ?? link?.api);
  // the linked organization unless --org names another; the list is read only to pick one
  const org = !values.org && link?.organization_id
    ? { id: link.organization_id, name: link.organization_name }
    : await pickOrg(api, values.org, { interactive: false });

  const body = { organization_id: org.id, name };
  if (values.description) body.description = values.description;
  if (values.client) {
    const accounts = listOf(await rest(api, `/organizations/${org.id}/accounts`, { query: { limit: 200 } }), "accounts");
    const a = match(accounts, values.client);
    if (!a) throw new CliError(`no client company in ${org.name} matches "${values.client}"${accounts.length ? ` (${accounts.slice(0, 8).map((x) => x.name).join(", ")})` : ""}`);
    body.account_id = a.id;
  }
  const r = await rest(api, "/projects", { method: "POST", body });
  const p = r?.project ?? r;
  if (!p?.id) throw new CliError("Ferris did not return the new project");

  // link this workspace to it, as ferris link would
  const was = link?.project_id && link.project_id !== p.id ? link.project_name : null;
  const newLink = { api, organization_id: org.id, organization_name: org.name, project_id: p.id, project_name: p.name ?? name, linked_at: new Date().toISOString(), linked_by: cred.email ?? cred.user_id };
  const file = writeLink(newLink);
  indexWorkspace(path.dirname(path.dirname(file)), newLink);
  if (!values.json) {
    ok(`Created ${ui.bold(p.name ?? name)} ${ui.dim(`· draft · ${org.name}`)}`);
    ok(`Linked this workspace to it${was ? ui.dim(` (was ${was})`) : ""}`);
  }
  // the local projects' documents go up before the app opens: its setup reads the kickoff's files first
  const { askAutoSync, linkedLocals, sendAll, sendLocal } = await import("./sync.js");
  const locals = linkedLocals(newLink).filter((x) => x.project.id === p.id);
  const answer = values.json ? (values.sync ? values.sync === "on" : null) : await askAutoSync(locals, { id: p.id, name: newLink.project_name }, values.sync, { kickoff: true });
  if (typeof answer === "boolean") writeLink({ ...newLink, auto_sync: answer });
  let sent = null;
  if (answer === true && locals.length) {
    if (values.json) {
      sent = [];
      for (const x of locals) {
        const rep = await sendLocal(api, x.slug, x.project, { kickoff: true });
        sent.push(rep);
        if (rep.stopped) break;
      }
    } else {
      line("");
      if (!(await sendAll(api, locals, { kickoff: true }))) warn("Not every document went up; the app's setup reads the ones that did, and you can add more there");
    }
  }
  const url = r?.app_url ?? null;
  const opened = url && !values["no-browser"] ? openBrowser(url) : false;
  const next = [step(cmd("project", "goal", '"..."'), "say what the project is for"), step(cmd("people", "add", "NAME"), "put your team on it"), step(cmd("plan"), "the plan, once the kickoff is confirmed")];
  if (values.json) return printJson({ project: p, app_url: url, linked: { workspace: workspaceRoot(), previous_project: was }, auto_sync: answer, ...(sent ? { kickoff_documents: sent } : {}) }, next);
  line("");
  if (url) line(`  ${opened ? "Opening" : "Open"} ${ui.accent(url)}`);
  info("The kickoff is confirmed in the app: until then the project stays a draft");
  line("");
  printNext(next);
  return 0;
}

