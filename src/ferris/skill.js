// The `ferris` skill (signed-in Ferris from the CLI): installed next to project-state on login, removed on logout.
import fs from "node:fs";
import path from "node:path";
import { detectAgents, skillTargets } from "../agents.js";
import { MARKER, PKG_ROOT, pkg, readMarker } from "../paths.js";

const SRC = path.join(PKG_ROOT, "skill", "ferris");
export const FERRIS_SKILL = "ferris";

export async function ferrisSkillTargets() {
  let ids = Object.keys(await detectAgents());
  if (!ids.length) ids = ["claude"];
  return skillTargets(ids).map((t) => ({ agent: t.agent, dir: path.join(path.dirname(t.dir), FERRIS_SKILL) }));
}

/** Install or refresh the ferris skill for every agent found. Skips a folder ferris did not make. */
export async function installFerrisSkill() {
  const done = [];
  for (const t of await ferrisSkillTargets()) {
    if (fs.existsSync(t.dir) && !readMarker(t.dir)) continue;
    fs.rmSync(t.dir, { recursive: true, force: true });
    fs.mkdirSync(t.dir, { recursive: true });
    fs.cpSync(SRC, t.dir, { recursive: true });
    const { name, version } = pkg();
    fs.writeFileSync(path.join(t.dir, MARKER), JSON.stringify({ package: name, version, installed_at: new Date().toISOString() }, null, 1) + "\n");
    done.push(t);
  }
  return done;
}

export async function removeFerrisSkill() {
  const done = [];
  for (const t of await ferrisSkillTargets()) {
    if (fs.existsSync(t.dir) && readMarker(t.dir)) {
      fs.rmSync(t.dir, { recursive: true, force: true });
      done.push(t);
    }
  }
  return done;
}
