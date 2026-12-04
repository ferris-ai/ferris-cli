// The next step after a command: the exact ferris commands that make sense from what it just showed or changed, so a
// person or an agent can go on without another lookup. Text output prints up to three "Next:" lines; --json output
// carries the whole list as `next: [{command, why}]`, built from the real names and T-numbers in the result.
import { line, ui } from "../ui.js";

/** A value as one shell word: as it is when that is safe, otherwise in double quotes. */
export function arg(v) {
  const s = String(v ?? "");
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** A ferris command from its parts, each part quoted when it needs to be. Parts that are null or "" are left out. */
export const cmd = (...parts) => ["ferris", ...parts.filter((p) => p !== null && p !== undefined && p !== "").map(String)].join(" ");

/** One next step. `command` is built with cmd(); `why` is a short plain reason. */
export const step = (command, why) => ({ command, why });

/** Drop empty and repeated steps, keep the order. */
export function nextList(steps) {
  const seen = new Set();
  return steps.filter((s) => s && s.command && !seen.has(s.command) && seen.add(s.command));
}

/** The "Next:" lines under a command's text output: at most three. */
export function printNext(steps, max = 3) {
  const list = nextList(steps).slice(0, max);
  if (!list.length) return;
  for (const s of list) line(`  ${ui.dim("Next:")} ${ui.accent(s.command)}${s.why ? ui.dim(`  ${s.why}`) : ""}`);
  line("");
}

/** --json output: the object with its next steps. */
export function printJson(obj, steps = []) {
  line(JSON.stringify({ ...obj, next: nextList(steps) }, null, 1));
  return 0;
}

