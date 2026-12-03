// The short setup after `ferris login` in a terminal: link this workspace, teach the agents the ferris commands (the
// ferris skill), connect them to Ferris's MCP server, and check in at session start. Each step says exactly what it
// would change and can be skipped; a step already done is passed over.
import os from "node:os";
import path from "node:path";
import { AGENTS, detectAgents, ferrisHookInstalled, hookFileFor, joinLabels } from "../agents.js";
import { readMarker, tilde, workspaceRoot } from "../paths.js";
import { runScriptAsync } from "../python.js";
import { box, closePrompts, confirm, info, line, ok, spin, stepBar, ui, warn } from "../ui.js";
import { connectedAgents, runConnect, runLink, serverName } from "./commands.js";
import { ferrisSkillTargets, installFerrisSkill } from "./skill.js";
import { readLink } from "./workspace.js";

const STEPS = ["Sign in", "Workspace", "Skill", "Agents", "Reminders"];

function step(i) {
  line(stepBar(STEPS, i));
  line("");
}

export async function setupAfterLogin(api) {
  try {
    const root = workspaceRoot();
    const isHome = path.resolve(root) === path.resolve(os.homedir());
    const found = Object.keys(await detectAgents());
    const agents = found.length ? found : ["claude"];

    // ---- workspace
    step(1);
    let link = readLink();
    let linkedNow = false;
    if (isHome) {
      info(`This is your home folder, not a project. Run ${ui.accent("ferris link")} in a project folder to connect it.`);
    } else if (link) {
      ok(`${tilde(root)} is linked to ${ui.bold(link.project_name ?? link.organization_name)}`);
    } else if (await confirm(`Link ${ui.bold(tilde(root))} to a Ferris project?`)) {
      await runLink(["--api", api]); // ends with its own blank line
      link = readLink();
      linkedNow = true;
    } else {
      info(`Skipped · ${ui.accent("ferris link")} later`);
    }
    if (!linkedNow) line("");

    // ---- the ferris skill
    step(2);
    const targets = await ferrisSkillTargets();
    if (targets.every((t) => readMarker(t.dir))) {
      ok(`Your agents already have the ferris skill`);
    } else {
      line(`  Teaches ${joinLabels(agents)} the ferris commands (brief, tasks, link, sync) and how to treat the`);
      line(`  [ferris] lines a session starts with. Adds:`);
      for (const t of targets) line(`    ${ui.bold("ferris skill")}   ${ui.dim(tilde(t.dir))}`);
      line(ui.dim(`  It applies in every session of these agents; ${ui.accent("ferris uninstall skill ferris")} removes it.`));
      line("");
      if (await confirm("Add it?")) {
        const done = await installFerrisSkill();
        ok(`Added ${ui.dim(done.map((t) => tilde(t.dir)).join(", "))}`);
      } else info(`Skipped · ${ui.accent("ferris install skill ferris")} later`);
    }
    line("");

    // ---- connect the agents to Ferris's MCP server
    step(3);
    const connected = connectedAgents(api);
    const missing = agents.filter((id) => !connected[id]);
    if (!missing.length) {
      ok(`${joinLabels(agents)} ${agents.length === 1 ? "is" : "are"} connected to Ferris`);
    } else {
      const name = serverName(api);
      line(`  Lets ${joinLabels(missing)} use Ferris's tools directly (tasks, documents, search). Adds the`);
      line(`  ${ui.bold(name)} MCP server ${ui.dim(`(${api}/ferris/mcp)`)} to:`);
      const where = { claude: "~/.claude.json (claude mcp add)", codex: "~/.codex/config.toml (codex mcp add)", cursor: "~/.cursor/mcp.json" };
      for (const id of missing) line(`    ${ui.bold(AGENTS[id].label.padEnd(12))} ${ui.dim(where[id])}`);
      line(ui.dim("  Each agent then asks you to sign in to Ferris once, in its own way."));
      line("");
      if (await confirm("Connect them?")) await runConnect(["--api", api, ...missing.flatMap((id) => ["--agent", id])]);
      else info(`Skipped · ${ui.accent("ferris connect")} later`);
    }
    line("");

    // ---- session-start reminders (needs a linked workspace)
    step(4);
    if (isHome || !link) {
      info("Reminders come with a linked workspace");
    } else {
      const off = agents.filter((id) => !ferrisHookInstalled(id));
      if (!off.length) {
        ok(`Reminders are on in ${tilde(root)}`);
      } else {
        line(`  When a ${joinLabels(off, "or")} session starts in ${ui.bold(tilde(root))}, Ferris checks what is waiting`);
        line(`  on you and asks at most one question (a client waiting, today's brief, new documents).`);
        for (const id of off) {
          const scope = AGENTS[id].workspaceHookFile ? "this workspace only" : "every folder, silent where there is no .ferris";
          line(ui.dim(`  ${AGENTS[id].label}: hook entries in ${tilde(hookFileFor(id))} (${scope})`));
        }
        line("");
        if (await confirm("Turn on reminders?")) {
          await spin("Turning on reminders", async () => {
            const r = await runScriptAsync("watch.py", ["install-hook", ...off.flatMap((id) => ["--agent", id])]);
            if (r.status !== 0) throw new Error((r.stderr || r.stdout).trim());
          }, { done: `Reminders on for ${joinLabels(off)}` });
          if (off.includes("codex")) info(`Codex runs a new hook only after you trust it: type ${ui.accent("/hooks")} in Codex once`);
        } else info(`Skipped · ${ui.accent("ferris watch install-hook")} later`);
      }
    }
    line("");

    const next = link && !isHome
      ? [`${ui.dim("Start a new")} ${joinLabels(agents.filter((a) => a !== "cursor" || agents.length === 1))} ${ui.dim("session in")} ${tilde(root)}`, `${ui.dim("Or try:")} ${ui.accent("ferris brief")}  ${ui.accent("ferris tasks --mine")}`]
      : [`${ui.dim("In a project folder:")} ${ui.accent("ferris link")}`, `${ui.dim("Then:")} ${ui.accent("ferris brief")}  ${ui.accent("ferris tasks --mine")}`];
    line(box(next, { title: "You're set" }));
    line("");
    return 0;
  } catch (e) {
    warn(`Setup stopped: ${e.message} · ${ui.accent("ferris status")} shows where things are`);
    return 0;
  } finally {
    closePrompts();
  }
}
