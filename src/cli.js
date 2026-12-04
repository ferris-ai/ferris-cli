import { parseArgs } from "node:util";
import { runDoctor } from "./doctor.js";
import { runFlow } from "./ferris/flow.js";
import { runAttach, runComment, runPeople, runSearch, runTask } from "./ferris/task.js";
import { runUpload } from "./ferris/upload.js";
import { runChanges } from "./ferris/history.js";
import { runContact, runInvite, runPeopleAdd } from "./ferris/people.js";
import { runProject } from "./ferris/project.js";
import { runForecast, runResearch } from "./ferris/research.js";
import { runDeliverable, runDeps, runMilestone, runPlan, runRequirement } from "./ferris/plan.js";
import { runDownload } from "./ferris/download.js";
import { LOGIN_HELP, runLogin, runLogout, runWhoami } from "./login.js";
import { runCheck } from "./ferris/check.js";
import { installFerrisSkill, removeFerrisSkill } from "./ferris/skill.js";
import {
  API_HELP, BRIEF_HELP, CONNECT_HELP, LINK_HELP, TASKS_HELP,
  runApi, runBrief, runConnect, runLink, runStatus, runTasks, runToken, runUnlink, runUpdates,
} from "./ferris/commands.js";
import { SYNC_HELP, runSync } from "./ferris/sync.js";
import { NEW_HELP, runNew } from "./new.js";
import { CliError, pkg, readMarker, SKILL_NAME, tilde } from "./paths.js";
import { PROFILES_HELP, runProfiles } from "./profiles.js";
import path from "node:path";
import { AGENT_IDS, AGENTS, detectAgents, parseAgents } from "./agents.js";
import { installForAgents, runSetup } from "./setup.js";
import { uninstallSkill } from "./skill.js";
import { runState, runWatch, STATE_HELP } from "./state.js";
import { banner, line, ok, ui } from "./ui.js";

export const HELP = `Get started
  ferris setup                                     guided first run: check, pick agents, install, start a project

Setup
  ferris install skill [--agent A]... [--dir P]    install or update the skill for Claude Code, Codex, Cursor
  ferris install skill ferris                      the ferris skill (signed-in commands) for your agents
  ferris uninstall skill [--agent A]... [--dir P]  remove it
  ferris new project-state [name] [options]        create a workspace for a project (ferris new project-state --help)
  ferris profiles [list|show|new]                  the prompt wording a project's state uses (delivery, general, yours)
  ferris doctor                                    check Python, Claude Code, the installed skill and reminders

Ferris account (optional; everything above works without one)
  ferris login [--api URL] [--no-browser]          sign in to Ferris in your browser
  ferris link [--org O] [--project P|--org-only]   link this workspace to a Ferris organization and project
  ferris status                                    this workspace: sign-in, link, connected agents
  ferris brief [--all] [--no-prep]                 today's brief: this project's part, or the whole day
  ferris flow [answer <T-n> <button>]              your Flow cards here, one at a time, and their buttons
  ferris tasks [--mine] [--all] [--planned]        open tasks; --mine: yours; --planned: not committed yet
  ferris task <T-n> [--status S] [--owner NAME]    one task and its comments; change it (status, owner, due, ...)
  ferris task <T-n> --commit|--blockers|--history  commit a planned task · what it waits on · its changes
  ferris task new <title> [--deliverable D]        create a task
  ferris task new <title> --client NAME            a task for a client contact, waiting for review before it goes out
  ferris task <T-n> --client NAME | --requests     give a task to a client contact · what it asks them, and their answers
  ferris comment <T-n> <text> [--mention NAME]     comment on a task
  ferris attach <T-n> <FILE> [--label TEXT]        attach a file to a task (up to 50 MB)
  ferris upload <FILE>...                          send files to the project's documents, like the app's Library
  ferris download <T-n> [FILE|--all]               save a task's attachments; download artifact: published files
  ferris search <query> [--task T-n]               search what the project knows (meetings, documents, notes)
  ferris research <query> [--org] [--bank NAME]    the project, its software banks and the organization, by source
  ferris plan                                      milestones, deliverables by workstream, requirements
  ferris deliverable|milestone|requirement [NAME]  one plan item and what is left on it; change it (--status, --due)
  ferris deliverable|milestone NAME --cancel       cancel a plan item (--yes off a terminal)
  ferris deps [--requirement R] [--open]           goal → requirements → deliverables → tasks, like Dependencies
  ferris changes [--since 7d] [--kind K]           what changed in the plan, who changed it, old → new
  ferris forecast [--what-if "..."]                finish dates and on-time odds; a what-if changes nothing
  ferris project goal ["text"] · project new NAME  the project's goal · a new draft project linked here
  ferris people [add NAME|EMAIL]                   who is on the project; add an organization member to it
  ferris invite <EMAIL> [--role R]                 invite someone to the organization
  ferris contact add <NAME> [--email E]            put a client contact on the project
  ferris updates [--days N]                        what changed for you
  ferris sync [local-project] · link --sync on|off send a local project's documents · send them on their own
  ferris connect [--agent A]...                    connect your agents to the Ferris MCP server
  ferris api <path> | --tool NAME · ferris token   call Ferris as you (for scripts and code)
  ferris whoami [--json] · ferris logout           who you are signed in as · sign out

For the agent
  ferris state <command> ...                       run a step of the state engine (ferris state --help)
  ferris watch <subcommand> ...                    reminder hook, registry, notes, project context skill

  ferris --version | --help

--agent claude|codex|cursor (repeatable; default: the agents found on this machine). --dir P installs into the
project folder P (.claude/skills, .agents/skills, .cursor/skills) instead of your user folders.
State lives in the nearest .ferris folder (git-ignored), created where you run ferris new.
Environment: PROJECT_STATE_HOME (overrides .ferris), CLAUDE_CONFIG_DIR (~/.claude), FERRIS_PYTHON, FERRIS_SKILL_DIR,
FERRIS_API_URL (Ferris environment for login), FERRIS_CONFIG_DIR (~/.config/ferris).`;

function colorHelp(text) {
  if (!ui.color) return text;
  return text
    .split("\n")
    .map((l) => {
      if (/^[A-Z][a-z ]+$/.test(l)) return ui.accent(l);
      const m = l.match(/^(  ferris [^ ]+(?: [^ ]+)*?)(\s{2,})(.*)$/);
      return m ? ui.bold(m[1]) + m[2] + ui.dim(m[3]) : l;
    })
    .join("\n");
}

function printHelp({ brand = true } = {}) {
  if (brand && ui.color) line(banner({ version: pkg().version }));
  line(colorHelp(HELP));
  if (brand && ui.color) line(`\n  ${ui.dim("New here?")} ${ui.accent("ferris setup")}\n`);
}

function skillArgs(rest) {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { dir: { type: "string" }, force: { type: "boolean" }, agent: { type: "string", multiple: true } },
  });
  const [what = "skill", which = "project-state"] = positionals;
  if (what !== "skill") throw new CliError(`unknown target "${what}" (available: skill)`);
  if (which !== "project-state" && which !== "ferris") throw new CliError(`unknown skill "${which}" (available: project-state, ferris)`);
  return { ...values, which };
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined:
      printHelp();
      return 0;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return 0;
    case "--version":
    case "-v":
      line(pkg().version);
      return 0;
    case "setup":
      return runSetup(rest);
    case "install": {
      const o = skillArgs(rest);
      if (o.which === "ferris") {
        if (o.agent?.length || o.dir) throw new CliError("the ferris skill goes to every agent you have; --agent and --dir don't apply to it");
        const done = await installFerrisSkill();
        for (const t of done) ok(`Added the ferris skill ${ui.dim(tilde(t.dir))}`);
        if (!done.length) line("  Nothing added: a ferris skill folder there was not installed by ferris.");
        return 0;
      }
      line(banner({ version: pkg().version, compact: true }));
      let agents = parseAgents(o.agent);
      if (!agents.length) agents = Object.keys(await detectAgents());
      if (!agents.length) agents = ["claude"];
      await installForAgents(agents, { dir: o.dir, force: o.force });
      line(`\n  ${ui.dim("Next:")} start a new agent session so it loads the skill, then ${ui.accent("ferris new project-state")} in your workspace\n`);
      return 0;
    }
    case "uninstall": {
      const o = skillArgs(rest);
      if (o.which === "ferris") {
        if (o.agent?.length || o.dir) throw new CliError("the ferris skill goes to every agent you have; --agent and --dir don't apply to it");
        const done = await removeFerrisSkill();
        for (const t of done) ok(`Removed ${tilde(t.dir)}`);
        if (!done.length) line("  The ferris skill is not installed.");
        return 0;
      }
      const ids = parseAgents(o.agent);
      const targets = (ids.length ? ids : AGENT_IDS).map((id) =>
        path.join(o.dir ? AGENTS[id].projectSkills(path.resolve(o.dir)) : AGENTS[id].userSkills(), SKILL_NAME));
      let n = 0;
      for (const target of targets) {
        if (!readMarker(target) && !o.force) continue;
        if (uninstallSkill({ target, force: o.force, log: () => {} })) {
          ok(`Removed ${tilde(target)}`);
          n++;
        }
      }
      if (!n) line("  No project-state skill installed by ferris was found there.");
      return 0;
    }
    case "new":
      return runNew(rest);
    case "profiles":
      return runProfiles(rest);
    case "state":
      return runState(rest);
    case "watch":
      return runWatch(rest);
    case "doctor":
      return runDoctor();
    case "login":
      return runLogin(rest);
    case "logout":
      return runLogout(rest);
    case "whoami":
      return runWhoami(rest);
    case "link":
      return runLink(rest);
    case "unlink":
      return runUnlink(rest);
    case "status":
      return runStatus(rest);
    case "brief":
      return rest.includes("--help") ? (line(BRIEF_HELP), 0) : runBrief(rest);
    case "flow":
      return runFlow(rest);
    case "task":
      return runTask(rest);
    case "comment":
      return runComment(rest);
    case "search":
      return runSearch(rest);
    case "download":
      return runDownload(rest);
    case "plan":
      return runPlan(rest);
    case "deps":
    case "dependencies":
      return runDeps(rest);
    case "deliverable":
    case "deliverables":
      return runDeliverable(rest);
    case "milestone":
    case "milestones":
      return runMilestone(rest);
    case "requirement":
    case "requirements":
      return runRequirement(rest);
    case "people":
      return rest[0] === "add" ? runPeopleAdd(rest.slice(1)) : runPeople(rest);
    case "attach":
      return runAttach(rest);
    case "upload":
      return runUpload(rest);
    case "changes":
      return runChanges(rest);
    case "research":
      return runResearch(rest);
    case "forecast":
      return runForecast(rest);
    case "project":
      return runProject(rest);
    case "invite":
      return runInvite(rest);
    case "contact":
    case "contacts":
      return runContact(rest);
    case "tasks":
      return runTasks(rest);
    case "updates":
      return runUpdates(rest);
    case "sync":
      return rest.includes("--help") ? (line(SYNC_HELP), 0) : runSync(rest);
    case "connect":
      return runConnect(rest);
    case "api":
      return runApi(rest);
    case "token":
      return runToken(rest);
    case "check":
      return runCheck(rest);
    default:
      throw new CliError(`unknown command "${cmd}" (ferris --help)`);
  }
}

export { NEW_HELP, PROFILES_HELP, STATE_HELP };
