// The `ferris` skill (signed-in Ferris from the CLI): installed next to project-state on login, removed on logout.
import fs from "node:fs";
import path from "node:path";
import { AGENT_IDS, AGENTS, detectAgents, skillTargets } from "../agents.js";
import { MARKER, PKG_ROOT, pkg, readMarker, SKILL_NAME } from "../paths.js";
import { installSkill } from "../skill.js";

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
    writeFerrisSkill(t.dir);
    done.push(t);
  }
  return done;
}

function writeFerrisSkill(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(SRC, dir, { recursive: true });
  const { name, version } = pkg();
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ package: name, version, installed_at: new Date().toISOString() }, null, 1) + "\n");
}

/** -1, 0 or 1 for two "x.y.z" versions; a prerelease ("0.3.0-beta.1") ranks below its release. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = String(v ?? "").split("-", 2);
    return { n: core.split(".").map((x) => Number.parseInt(x, 10) || 0), pre: pre !== undefined };
  };
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x.n[i] ?? 0) !== (y.n[i] ?? 0)) return (x.n[i] ?? 0) < (y.n[i] ?? 0) ? -1 : 1;
  if (x.pre !== y.pre) return x.pre ? -1 : 1;
  return 0;
}

const isStale = (dir, name, version) => {
  const m = readMarker(dir);
  return Boolean(m && m.package === name && compareVersions(m.version, version) < 0) ? m : null;
};

// Working copies live one level down in a hidden folder next to the skills, so no agent loads them as a skill.
const STAGING = ".ferris-staging";

/**
 * Replace a skill folder with a fresh copy without ever leaving it half-written: the new copy is built in the staging
 * folder, marker last, then swapped in with two renames. Two sessions refreshing at once each build their own copy;
 * whichever swap runs leaves a complete folder, and a swap that loses the race cleans up after itself.
 */
function swapIn(dir, build) {
  const stage = path.join(path.dirname(dir), STAGING);
  fs.mkdirSync(stage, { recursive: true });
  const tag = `${path.basename(dir)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const fresh = path.join(stage, `new-${tag}`);
  const old = path.join(stage, `old-${tag}`);
  try {
    build(fresh);
    fs.renameSync(dir, old);
    try {
      fs.renameSync(fresh, dir);
    } catch (e) {
      fs.renameSync(old, dir);
      throw e;
    }
    fs.rmSync(old, { recursive: true, force: true });
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
}

/**
 * Clean up after a refresh that was cut off (the process killed mid-swap): put back a skill folder that went missing
 * from its newest set-aside copy, then remove working copies over a minute old (newer ones may be another session's).
 */
function recoverStaging(base, skills) {
  const stage = path.join(base, STAGING);
  let names;
  try {
    names = fs.readdirSync(stage);
  } catch {
    return;
  }
  for (const skill of skills) {
    const dir = path.join(base, skill);
    if (fs.existsSync(dir)) continue;
    const olds = names
      .filter((n) => n.startsWith(`old-${skill}-`) && readMarker(path.join(stage, n)))
      .map((n) => ({ n, t: fs.statSync(path.join(stage, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (olds.length) {
      try {
        fs.renameSync(path.join(stage, olds[0].n), dir);
      } catch {}
    }
  }
  for (const n of fs.existsSync(stage) ? fs.readdirSync(stage) : []) {
    const p = path.join(stage, n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > 60_000) fs.rmSync(p, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * At session start: refresh every skill copy ferris installed from an older version of this package, for each agent,
 * so upgrading the CLI also updates what the agents read. User-level folders always; this project's folders only when
 * `project` is set (inside a workspace). Only folders with ferris's marker for this package are touched, never to an
 * older version. Returns what was updated; a folder that fails keeps its old copy.
 */
export function refreshStaleSkills({ cwd = process.cwd(), project = false } = {}) {
  const { name, version } = pkg();
  const dirs = new Set();
  for (const id of AGENT_IDS) {
    const bases = [AGENTS[id].userSkills(), ...(project ? [AGENTS[id].projectSkills(cwd)] : [])];
    for (const base of bases) for (const skill of [SKILL_NAME, FERRIS_SKILL]) dirs.add(path.join(base, skill));
  }
  for (const base of new Set([...dirs].map((d) => path.dirname(d)))) recoverStaging(base, [SKILL_NAME, FERRIS_SKILL]);
  const updated = [];
  for (const dir of dirs) {
    const m = isStale(dir, name, version);
    if (!m) continue;
    try {
      swapIn(dir, (fresh) => {
        if (path.basename(dir) === FERRIS_SKILL) writeFerrisSkill(fresh);
        else installSkill({ target: fresh, log: () => {} });
        // another session may have refreshed it while this copy was built
        if (!isStale(dir, name, version)) throw new Error("already refreshed");
      });
      updated.push({ dir, from: m.version, to: version });
    } catch {}
  }
  return updated;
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
