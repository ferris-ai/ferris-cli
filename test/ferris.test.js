// The signed-in commands and the session-start check, against the fake Ferris server. No real Ferris, no Keychain,
// no real agent settings: HOME and every agent folder point into a temp directory.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, taskRefs } from "../src/ferris/check.js";
import { proposeMap } from "../src/ferris/commands.js";
import { answerText, parseQuestion } from "../src/ferris/task.js";
import { draftReview } from "../src/ferris/download.js";
import { isDay } from "../src/ferris/format.js";
import { dropMirrors, groupBursts } from "../src/ferris/history.js";
import { dependencyTree, pickItem } from "../src/ferris/plan.js";
import { fakeFerris, sampleData } from "./fake-ferris.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "ferris.js");

function sandbox(api) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ferris-ws-")));
  const ws = path.join(root, "vertex-work");
  fs.mkdirSync(ws);
  const browser = path.join(root, "browser.mjs");
  fs.writeFileSync(browser, "#!/usr/bin/env node\nawait fetch(process.argv[2]).catch(() => {});\n", { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: root,
    FERRIS_CONFIG_DIR: path.join(root, "config"),
    FERRIS_CREDENTIAL_STORE: "file",
    FERRIS_API_URL: api,
    FERRIS_BROWSER: browser,
    FERRIS_BRIEF_POLL_MS: "50",
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    CODEX_HOME: path.join(root, "codex"),
    CURSOR_HOME: path.join(root, "cursor"),
    NO_COLOR: "1",
  };
  for (const k of ["FORCE_COLOR", "PROJECT_STATE_HOME", "FERRIS_SKILL_DIR", "CLAUDE_PROJECT_DIR", "CURSOR_PROJECT_DIR"]) delete env[k];
  const run = (args, { cwd = ws, input, extraEnv = {} } = {}) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv }, cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      if (input !== undefined) p.stdin.end(input);
      p.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const json = async (args, opts) => {
    const r = await run(args, opts);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}${r.stdout}`);
    return JSON.parse(r.stdout);
  };
  const cache = (name) => JSON.parse(fs.readFileSync(path.join(ws, ".ferris", "cache", `${name}.json`), "utf8"));
  return { root, ws, env, run, json, cache };
}

async function signedInWorkspace(t, data) {
  const f = await fakeFerris({ data });
  t.after(f.close);
  const s = sandbox(f.api);
  const r = await s.run(["login"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return { f, s };
}

test("link: one organization is picked for you, the project by name; status and tasks follow the link", async (t) => {
  const { f, s } = await signedInWorkspace(t);
  const r = await s.run(["link", "--project", "vertex"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Organization: Acme Delivery/);
  const link = JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8"));
  assert.equal(link.organization_id, "org-1");
  assert.equal(link.project_id, "p-vertex");
  assert.equal(link.project_name, "Vertex Rollout");
  assert.equal(link.linked_by, "dev@example.test");
  assert.ok(!JSON.stringify(link).includes("rt_"), "no token in the link file");

  const st = await s.json(["status", "--json"]);
  assert.equal(st.signed_in, true);
  assert.equal(st.link.project_name, "Vertex Rollout");
  assert.equal(st.app, null, "a local API names no app");
  const { appAddress } = await import("../src/ferris/commands.js");
  assert.equal(appAddress("https://api.example.test"), "https://example.test");
  assert.equal(appAddress("http://localhost:8000"), null);

  // mine = assigned (t1), created by me (t2), mentioning me (t3); not someone else's (t4) or finished work (t5);
  // the agent actor with my name is not me
  const mine = await s.json(["tasks", "--mine", "--json"]);
  assert.deepEqual(mine.tasks.map((x) => [x.task_number, x.why.join("+")]).sort(), [[1, "assigned"], [2, "created"], [3, "mentioned"]]);
  const all = await s.json(["tasks", "--mine", "--all", "--json"]);
  assert.deepEqual(all.tasks.map((x) => x.task_number).sort(), [1, 2, 3, 7], "the whole org, not other orgs");
  const open = await s.json(["tasks", "--json"]);
  assert.equal(open.count, 4, "the linked project's open tasks");

  const ups = await s.json(["updates", "--json"]);
  assert.deepEqual(ups.updates.map((u) => u.task_id), ["t3"], "the linked project");
  const upsAll = await s.json(["updates", "--all", "--json"]);
  assert.equal(upsAll.updates.length, 2);
  assert.ok(f.st.calls.includes("GET /ferris/v1/me/recent-updates"));

  assert.match((await s.run(["unlink"])).stdout, /Unlinked/);
  assert.ok(!fs.existsSync(path.join(s.ws, ".ferris", "link.json")));
});

test("link refuses to guess between organizations when nobody can be asked", async (t) => {
  const data = { ...sampleData(), orgs: [{ id: "org-1", name: "Acme Delivery" }, { id: "org-2", name: "Other Org" }] };
  const { s } = await signedInWorkspace(t, data);
  const r = await s.run(["link"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /you are in 2 organizations; pass --org/);
  const ok = await s.run(["link", "--org", "acme", "--org-only"]);
  assert.equal(ok.status, 0, ok.stderr);
  const link = JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8"));
  assert.equal(link.organization_id, "org-1");
  assert.equal(link.project_id, undefined);
  // documents go to a project: sending them on their own needs one
  const sync = await s.run(["link", "--sync", "on"]);
  assert.equal(sync.status, 1);
  assert.match(sync.stderr, /link one first with ferris link --project NAME/);
  // the same on a new organization-only link: refused, not dropped
  const fresh = await s.run(["link", "--org", "acme", "--org-only", "--sync", "on"]);
  assert.equal(fresh.status, 1);
  assert.match(fresh.stderr, /documents go to a Ferris project/);
  // the people commands print their own help
  const help = await s.run(["invite", "--help"]);
  assert.match(help.stdout, /ferris invite <EMAIL>/);
  assert.doesNotMatch(help.stdout, /ferris task </);
});

test("pickItem: an exact name wins over a list number", () => {
  const items = [{ title: "Alpha" }, { title: "2" }, { title: "Beta" }];
  assert.equal(pickItem(items, "2", "deliverable").title, "2");
  assert.equal(pickItem(items, "3", "deliverable").title, "Beta");
});

test("brief: an error when it cannot be read; a project workspace gets its project's part, --all the whole day", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const none = await s.run(["brief"]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /briefs\/today.* failed \(404\)/);

  data.brief = {
    for_date: "2026-11-12",
    headline: "Two things need you today",
    moves: [
      { rank: 1, title: "Map the tax codes", project_id: "p-vertex", project_name: "Vertex Rollout", task_number: 1, fact: "It unblocks three tasks." },
      { rank: 2, title: "Board pack draft", project_id: "p-other", project_name: "Harbor Reporting", task_number: 7, reason: "due Friday" },
    ],
    projects: [
      { project_id: "p-vertex", name: "Vertex Rollout", status_label: "At risk", next: "Get the test plan approved", summary: { days_late: 3 } },
      { project_id: "p-other", name: "Harbor Reporting", status_label: "On track" },
    ],
    quick_calls: [{ question: "Approve the TMS sandbox?", project_id: "p-other", project_name: "Harbor Reporting", task_number: 3, recommendation: "Agree" }],
    coming_up: { meetings: [], deadlines: [{ label: "Integration design", date: "2026-11-20", project_id: "p-vertex", project_name: "Vertex Rollout" }] },
  };
  data.briefPrepSteps = 1; // the prep call says "preparing"; the first read after it is finished

  // the project's part: its row, its move with its place in the day, and what other projects hold
  const r = await s.run(["brief"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Vertex Rollout {2}At risk · 3 days late/);
  assert.match(r.stdout, /Up next: Get the test plan approved/);
  assert.match(r.stdout, /Map the tax codes · T-1 \(#1 of 2 today\)/);
  assert.doesNotMatch(r.stdout, /Board pack draft|Approve the TMS sandbox/);
  assert.match(r.stdout, /1 move and 1 quick call in your other projects · ferris brief --all/);
  assert.deepEqual(f.st.prepProjects, ["p-vertex"], "only this project's sentences are prepared");
  const state = JSON.parse(fs.readFileSync(path.join(s.env.FERRIS_CONFIG_DIR, "brief.json"), "utf8"));
  assert.equal(state.scopes["org-1:p-vertex"].opened, true, "opened, per person and scope");

  // the whole day
  const all = await s.run(["brief", "--all", "--no-prep"]);
  assert.match(all.stdout, /Two things need you today/);
  assert.match(all.stdout, /Map the tax codes · Vertex Rollout · T-1 {2}← this workspace/);
  assert.match(all.stdout, /Board pack draft · Harbor Reporting · T-7/);
  assert.match(all.stdout, /Approve the TMS sandbox\? · Harbor Reporting/);
  assert.equal(f.st.prepCalls, 1, "--no-prep does not prepare");
});

test("brief: a paused project is one line; a milestone's date says who set it, and a note is shown", async (t) => {
  const data = sampleData();
  data.brief = {
    for_date: "2026-11-12",
    headline: "One thing needs you",
    moves: [],
    projects: [{ project_id: "p-vertex", name: "Vertex Rollout", status_label: "Beta overdue", paused: false, next: "Beta was due Nov 10 (client date) · not met", note: { text: "Waiting on the client's test data.", about: "milestone", name: "Beta" }, summary: { days_late: 4 } }],
    quick_calls: [],
    coming_up: { meetings: [], deadlines: [{ kind: "milestone", label: "Launch", date: "2026-11-20", date_source: "client", project_id: "p-vertex", project_name: "Vertex Rollout" }] },
  };
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);

  const r = await s.run(["brief", "--no-prep"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Vertex Rollout {2}Beta overdue · 4 days late/);
  assert.match(r.stdout, /Up next: Beta was due Nov 10 \(client date\) · not met/);
  assert.match(r.stdout, /Note on Beta: Waiting on the client's test data\./);
  assert.match(r.stdout, /Milestone: Launch Vertex Rollout · .* \(client date\)/);

  data.brief.projects[0] = { ...data.brief.projects[0], status_label: "4 days late", next: "Next milestone: Launch · Nov 20 (client date)" };
  const late = await s.run(["brief", "--no-prep"]);
  assert.match(late.stdout, /Vertex Rollout {2}4 days late {2}/);
  assert.doesNotMatch(late.stdout, /late · 4 days late/);
  assert.match(late.stdout, /Up next: Milestone: Launch · Nov 20 \(client date\)/);

  data.brief.projects[0] = { ...data.brief.projects[0], status_label: "2 late" };
  assert.match((await s.run(["brief", "--no-prep"])).stdout, /Vertex Rollout {2}2 late · 4 days late/);

  data.brief.coming_up.deadlines[0].date_source = "internal";
  data.brief.projects[0] = { ...data.brief.projects[0], status_label: "Beta overdue", paused: true };
  const paused = await s.run(["brief", "--no-prep"]);
  assert.match(paused.stdout, /Vertex Rollout {2}Paused {2}/);
  assert.doesNotMatch(paused.stdout, /Up next|Note on|days late|Beta overdue/);
  assert.match(paused.stdout, /Milestone: Launch Vertex Rollout · [^\n(]*\n/);
});

test("brief still being written: shows what is ready, follows in the background, and the next message hears once", async (t) => {
  const data = sampleData();
  data.brief = {
    for_date: "2026-11-12",
    headline: "One thing needs you",
    moves: [{ rank: 1, title: "Map the tax codes", project_id: "p-vertex", project_name: "Vertex Rollout", task_number: 1, fact: "It unblocks three tasks." }],
    projects: [{ project_id: "p-vertex", name: "Vertex Rollout", status_label: "At risk" }],
    quick_calls: [],
    coming_up: {},
  };
  data.briefPrepSteps = 1e9; // Ferris keeps writing until the test says otherwise
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const statePath = path.join(s.env.FERRIS_CONFIG_DIR, "brief.json");
  const scope = () => JSON.parse(fs.readFileSync(statePath, "utf8")).scopes["org-1:p-vertex"];
  const prompt = () => s.run(["check", "--prompt"], { input: JSON.stringify({ session_id: "s1", cwd: s.ws }) });

  const r = await s.run(["brief", "--wait", "0"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Still preparing: Ferris is still writing this brief\. These are the key things so far\./);
  assert.match(r.stdout, /Map the tax codes · T-1/, "what is ready is shown now");
  assert.match(r.stdout, /ferris brief --follow waits for it/);
  assert.ok(scope().pending && !scope().ready_at);
  // the background refresh may bring other news meanwhile; the brief itself is not mentioned yet
  assert.doesNotMatch((await prompt()).stdout, /Today's brief/, "nothing about the brief while it is still being written");

  data.briefPrepSteps = 0; // finished: the background follower sees it on its next read
  const until = Date.now() + 10000;
  while (!scope().ready_at && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
  assert.ok(scope().ready_at, "the background follower recorded the finished brief");

  const told = await prompt();
  const ctx = JSON.parse(told.stdout).hookSpecificOutput;
  assert.equal(ctx.hookEventName, "UserPromptSubmit");
  assert.match(ctx.additionalContext, /^\[ferris\] Today's brief, which was still being written when you showed it, is finished\./);
  assert.match(ctx.additionalContext, /run `ferris brief --no-prep`/);
  assert.doesNotMatch((await prompt()).stdout, /Today's brief/, "said once");

  const f = await s.run(["brief", "--follow"]);
  assert.equal(f.status, 0, f.stderr);
  assert.match(f.stdout, /Your brief is ready/);
  assert.doesNotMatch(f.stdout, /Still preparing/);
});

test("flow: the project's cards with their digests and buttons, and answers made as the user", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const none = await s.run(["flow"]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /flow\/cards.* failed \(404\)/);

  data.flow = {
    "p-vertex": [
      {
        task_id: "t1", task_number: 406, title: "Managed-app environments", situation: "approve",
        brief: { headline: "Approve: Managed-app environments", why_it_matters: "T-202 waits on it" },
        buttons: [{ key: "approve", label: "Approve" }, { key: "request_changes", label: "Ask for changes", input_label: "What should change?" }],
        impact: { unblocks_count: 1 },
        plan: {
          workstream: { name: "Platform" }, deliverable: { title: "Test environments" },
          milestones: [
            { name: "Beta", target_date: "2026-11-10", status: "missed", overdue: false },
            { name: "Pilot", target_date: "2026-11-20", status: "planned", overdue: true },
            { name: "Launch", target_date: "2026-12-10", status: "planned", overdue: false },
            { name: "Kickoff", target_date: "2026-10-01", status: "met", overdue: false },
          ],
        },
        digest: { headline: "Jacob's environments are ready for you", sitrep: "Both environments are set up.", recommended: { button: "approve", reason: "It matches the plan" } },
      },
      {
        task_id: "t2", task_number: 12, title: "Tax codes from Marco", situation: "follow_up",
        brief: { headline: "Follow up: Tax codes from Marco" },
        buttons: [
          { key: "nudge", label: "Nudge" },
          { key: "hand_to", label: "Hand to", needs_person: true },
          {
            key: "not_needed", label: "Not needed",
            reasons: [{ key: "already_done", label: "Already done" }, { key: "covered_by_task", label: "Covered by another task" }],
          },
        ],
        digest: null,
      },
    ],
  };
  data.flowDigests = { t2: { headline: "Marco owes the codes since Monday" } };
  data.flowPrepReads = 1e9;

  const cards = await s.json(["flow", "--json"]);
  assert.equal(cards.items.length, 2);
  assert.equal(cards.preparing, 1);
  const short = await s.json(["flow", "--list", "--json"]);
  assert.deepEqual(Object.keys(short), ["cards", "more", "preparing", "paused", "next"]);
  assert.equal(short.paused, false);
  assert.equal(short.cards[0].ref, "T-406");
  assert.equal(short.cards[0].recommended, "approve");
  assert.ok(short.cards[0].buttons.includes("request_changes"));

  // run by an agent (no terminal): every card, its buttons, how to answer
  const list = await s.run(["flow"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /Flow · Vertex Rollout/);
  assert.match(list.stdout, /T-406 {2}Jacob's environments are ready for you/);
  assert.match(list.stdout, /Platform › Test environments · Beta missed · Pilot overdue · Launch Dec 10/);
  assert.doesNotMatch(list.stdout, /Kickoff/);
  assert.doesNotMatch(list.stdout, /project is paused/);
  data.flowPaused = true;
  assert.match((await s.run(["flow"])).stdout, /This project is paused: only decisions and questions are shown/);
  assert.equal((await s.json(["flow", "--list", "--json"])).paused, true);
  data.flowPaused = false;
  assert.match(list.stdout, /Ferris recommends: It matches the plan/);
  assert.match(list.stdout, /Buttons: approve\*, request_changes \(needs --input: What should change\?\)/);
  assert.match(list.stdout, /T-12 {2}Follow up: Tax codes from Marco/);
  assert.match(list.stdout, /still preparing this card's digest/);
  assert.match(list.stdout, /hand_to \(needs --person\)/);
  assert.match(list.stdout, /not_needed \(needs --reason: already_done, covered_by_task\)/);
  assert.match(list.stdout, /Before answering, read the card's task: ferris task <T-number> · then ferris flow answer <T-number> <button> · 1 still being prepared/);

  // answers: checked against the card's buttons before anything is sent
  let r = await s.run(["flow", "answer", "T-406", "request_changes"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /request_changes needs --input: What should change\?/);
  r = await s.run(["flow", "answer", "T-406", "close"]);
  assert.match(r.stderr, /T-406 has no "close" button; it has: approve, request_changes/);
  r = await s.run(["flow", "answer", "T-999", "approve"]);
  assert.match(r.stderr, /T-999 is not one of your Flow cards in Vertex Rollout/);
  assert.equal(f.st.answers.length, 0);

  // nothing changes on a card until its task was read, with what the project knows about it
  r = await s.run(["flow", "answer", "12", "hand_to", "--person", "sam"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /read T-12 first: ferris task T-12 shows the task/);
  assert.equal((await s.run(["task", "2"])).status, 0); // the fixture's t2 is card T-12's task
  // not needed: why, and for covered_by_task the task that covers it (refused here, so the card stays)
  data.flowResults.not_needed = { status: "refused", task_id: "t2", summary: "Kept for the test" };
  r = await s.run(["flow", "answer", "12", "not_needed"]);
  assert.match(r.stderr, /not_needed needs --reason: already_done, covered_by_task/);
  r = await s.run(["flow", "answer", "12", "not_needed", "--reason", "nope"]);
  assert.match(r.stderr, /--reason must be one of: already_done, covered_by_task/);
  r = await s.run(["flow", "answer", "12", "not_needed", "--reason", "covered_by_task"]);
  assert.match(r.stderr, /covered_by_task needs --covered-by/);
  assert.equal(f.st.answers.length, 0);
  r = await s.run(["flow", "answer", "12", "not_needed", "--reason", "Covered by another task", "--covered-by", "T-1"]);
  assert.equal(r.status, 1, "the fake refuses it, so the card stays for the next answers");
  assert.match(r.stderr + r.stdout, /Kept for the test/);
  assert.deepEqual(f.st.answers[0], {
    project_id: "p-vertex", task_id: "t2", button: "not_needed", reason_pick: "covered_by_task", linked_task_id: "t1",
  });
  r = await s.run(["flow", "answer", "12", "not_needed", "--reason", "already_done"]);
  assert.deepEqual(f.st.answers[1], { project_id: "p-vertex", task_id: "t2", button: "not_needed", reason_pick: "already_done" });

  r = await s.run(["flow", "answer", "12", "hand_to", "--person", "sam"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.answers[2], { project_id: "p-vertex", task_id: "t2", button: "hand_to", person_actor_id: "a-sam" });

  // the app's Flow agent would have told people: say so, with Ferris's drafts
  data.flowResults.approve = {
    status: "applied", task_id: "t1", button: "approve", summary: "Approved", others_not_told: true,
    drafted_messages: [
      { to: "Jacob", channel: "comment", text: "Approved, go ahead with T-202" },
      { to: "Marco", actor_id: "a-marco", channel: "slack", where: "#infra", text: "Environments are approved" },
    ],
  };
  assert.equal((await s.run(["search", "managed app environments", "--task", "1"])).status, 0); // t1 is card T-406's task
  r = await s.run(["flow", "answer", "T-406", "approve"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Approved/);
  assert.match(r.stdout, /In the app Ferris would now tell the people who wait on this\. From the CLI nobody was told\./);
  assert.match(r.stdout, /To Jacob \(comment\): Approved, go ahead with T-202/);
  assert.match(r.stdout, /To Marco \(slack #infra\): Environments are approved/);
  assert.deepEqual(f.st.answers[3], { project_id: "p-vertex", task_id: "t1", button: "approve" });

  const empty = await s.run(["flow"]);
  assert.match(empty.stdout, /Nothing waits on you here right now/);
});

test("task: a T-number also finds an issue task and a cancelled task", async (t) => {
  const data = sampleData();
  data.tasks["p-vertex"].push(
    { id: "t8", task_number: 8, kind: "issue", title: "Dates disagree", status: "pending", priority: "high", assignees: [], created_by_actor_id: "a-sam" },
    { id: "t9", task_number: 9, title: "Old plan", status: "cancelled", priority: "low", assignees: [], created_by_actor_id: "a-sam" },
  );
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["task", "T-8"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-8 Dates disagree/);
  r = await s.run(["task", "T-9"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-9 Old plan/);
});

test("task and comment: read a task with what the project knows, then change only its status or comment on it", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);

  // writes wait until the task was read
  let r = await s.run(["comment", "T-1", "Started on the mapping"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /read T-1 first: ferris task T-1/);
  r = await s.run(["task", "T-1", "--status", "in_progress"]);
  assert.match(r.stderr, /read T-1 first/);

  r = await s.run(["task", "T-1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-1 Map the tax codes/);
  assert.match(r.stdout, /in progress · high · due Nov 20/);
  assert.match(r.stdout, /Map each product to its Vertex tax code\./);
  assert.match(r.stdout, /What the project knows/);
  assert.match(r.stdout, /Marco owns the tax codes.*\n\s+Kickoff notes/);
  assert.match(f.st.searches[0].query, /^Map the tax codes\. Map each product/);

  r = await s.run(["comment", "T-1", "Mapping", "the", "first", "family", "--mention", "sam"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Commented on T-1 · 1 mentioned/);
  assert.deepEqual(f.st.comments.at(-1), { id: "c1", task_id: "t1", body: "@[a-sam] Mapping the first family", mention_actor_ids: ["a-sam"] });
  // read back: the mention and the author by name, not their ids
  Object.assign(f.st.comments.at(-1), { author_actor_id: "a-dana", created_at: "2026-11-18T18:03:28Z" });
  r = await s.run(["task", "T-1"]);
  assert.match(r.stdout, /Dana Dev · \w{3} \d+\n\s+@Sam Mapping the first family/);

  r = await s.run(["task", "T-1", "--status", "completed"]);
  assert.match(r.stderr, /completing a task needs --resolution/);
  r = await s.run(["task", "T-1", "--status", "cancelled"]);
  assert.match(r.stderr, /cancelling a task needs --reason/);
  r = await s.run(["task", "T-1", "--status", "done-ish"]);
  assert.match(r.stderr, /status must be one of/);
  r = await s.run(["task", "T-1", "--status", "completed", "--resolution", "All families mapped"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-1 is now completed/);
  assert.deepEqual(f.st.patches, [{ task_id: "t1", status: "completed", resolution: "All families mapped" }]);

  // an unreachable knowledge service says so and still lets the user work
  data.knowledgeDown = true;
  r = await s.run(["task", "2"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /What the project knows: search failed/);
  assert.equal((await s.run(["comment", "2", "Picking this up"])).status, 0);

  const found = await s.json(["search", "tax codes", "--json"]).catch(() => null);
  assert.equal(found, null, "a failed search is an error when asked for directly");
  data.knowledgeDown = false;
  const hits = await s.json(["search", "tax codes", "--json"]);
  assert.equal(hits.results[0].title, "Kickoff notes");
  assert.ok(f.st.searches.every((x) => x.via === "rest"));
  assert.equal((await s.run(["task", "9"])).status, 1);
});

test("decide: one question at most, in rank order, never the same one twice a day", () => {
  const link = { organization_id: "org-1", organization_name: "Acme", project_id: "p-vertex", project_name: "Vertex Rollout" };
  const ferris = {
    updates: sampleData().updates,
    disagreements: [{ deliverable: "D-1", title: "Taxability matrix", local: "not_started", as_of: "2026-05-10", ferris_title: "Taxability matrix", ferris: "completed" }],
    brief: { supported: true, opened_today: false },
  };
  const local = { due: [{ ws: "/w/vertex", line: "[project-state] Vertex: 2 new files. Ask the user whether to update it now.", fact: "[project-state] Vertex: 2 new files." }] };
  const d1 = decide({ local, ferris, link, signed: true });
  assert.equal(d1.question.rank, 1);
  assert.match(d1.question.ask, /One thing in Ferris is waiting on the user: a client is waiting on T-3 "Confirm go-live date"/);
  assert.ok(d1.facts.some((x) => /Local state and Ferris differ on D-1/.test(x)));
  assert.ok(d1.facts.some((x) => /Vertex: 2 new files\.$/.test(x)), "lower ranks become plain facts");
  assert.ok(!d1.facts.some((x) => /Harbor/.test(x)), "the other project's update is not this workspace's");
  const raised = Object.fromEntries(d1.question.keys.map((k) => [k, true]));
  assert.equal(decide({ local, ferris, link, signed: true, raised }).question.rank, 2);
  // a new waiting item makes the waiting question new again, and it lists everything waiting
  const more = { ...ferris, updates: [...ferris.updates, { type: "mention", project_id: "p-vertex", project_name: "Vertex Rollout", task_id: "t9", task_number: 9, title: "Sign the SOW" }] };
  const d2 = decide({ local, ferris: more, link, signed: true, raised });
  assert.equal(d2.question.rank, 1);
  assert.match(d2.question.ask, /^2 things in Ferris are waiting on the user: a client is waiting on T-3 .*; you were mentioned in T-9 "Sign the SOW"/);
  // not signed in: only the local finding, worded as before
  const lite = decide({ local, ferris: null, link: null, signed: false });
  assert.equal(lite.question.ask, local.due[0].line);
  assert.deepEqual(lite.facts, []);
  // brief only when the server offers it and it was not opened today
  const b = decide({ local: null, ferris: { brief: { supported: true, opened_today: false } }, link, signed: true });
  assert.match(b.question.ask, /daily brief for Vertex Rollout \(its part of the user's day\) has not been opened today/);
  const orgOnly = { organization_id: "org-1", organization_name: "Acme" };
  assert.match(decide({ local: null, ferris: { brief: { supported: true } }, link: orgOnly, signed: true }).question.ask, /daily brief for Acme has not been opened today/);
  assert.equal(decide({ local: null, ferris: { brief: { supported: true, opened_today: true } }, link, signed: true }).question, null);
  assert.equal(decide({ local: null, ferris: { brief: { supported: false } }, link, signed: true }).question, null);
});

test("proposeMap pairs local and Ferris deliverables one to one by title", () => {
  const pairs = proposeMap(
    [{ id: "D-1", title: "Taxability Matrix" }, { id: "D-2", title: "Integration design document" }, { id: "D-3", title: "Training" }],
    [{ id: "e1", title: "Taxability matrix" }, { id: "e2", title: "Integration design" }, { id: "e3", title: "Data migration" }],
  );
  assert.deepEqual(pairs.map((p) => [p.deliverable, p.ferris_id]), [["D-1", "e1"], ["D-2", "e2"]]);
});

function makeLocalProject(s, slug, deliverables) {
  const pdir = path.join(s.ws, ".ferris", "projects", slug);
  fs.mkdirSync(path.join(pdir, "snapshots"), { recursive: true });
  fs.mkdirSync(path.join(pdir, "store"), { recursive: true });
  fs.writeFileSync(path.join(pdir, "store", "B1.json"), "{}"); // a processed batch: the project is tracked
  const inbox = path.join(s.ws, "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, "sow.md"), "Statement of work\n");
  fs.writeFileSync(path.join(inbox, "kickoff.md"), "Kickoff notes\n");
  fs.writeFileSync(path.join(pdir, "config.json"), JSON.stringify({ project: { name: "Vertex", slug }, cadence: "on_new", mode: "ask", sources: [{ type: "folder", path: inbox }] }));
  const objects = Object.fromEntries(deliverables.map(([id, title, status]) => [id, { object_type: "deliverable", title, status }]));
  fs.writeFileSync(path.join(pdir, "snapshots", "B1.snapshot.json"), JSON.stringify({ as_of: "2026-05-10", objects }));
  return { pdir, inbox };
}

test("the session-start check: Ferris and local findings ranked into one question, in each agent's format", async (t) => {
  const { s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  const { inbox } = makeLocalProject(s, "vertex", [["D-1", "Taxability matrix", "not_started"], ["D-2", "Integration design", "in_progress"]]);
  assert.equal((await s.run(["watch", "register", "vertex"])).status, 0);

  // match local deliverables to Ferris's: D-1 is not started locally but completed in Ferris
  const map = await s.json(["link", "map", "vertex", "--json", "--yes"]);
  assert.deepEqual(map.pairs.map((p) => [p.deliverable, p.ferris_id]), [["D-1", "e1"], ["D-2", "e2"]]);

  // the async part (Claude Code): fetch, cache, and bring up what waits on the user
  const hook = (sid, source = "startup") => JSON.stringify({ session_id: sid, source, cwd: s.ws });
  let r = await s.run(["check", "--remote"], { input: hook("s1") });
  assert.equal(r.status, 0, r.stderr);
  let ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^\[ferris\] One thing in Ferris is waiting on the user: a client is waiting on T-3 "Confirm go-live date"/);
  const cached = s.cache("ferris");
  assert.equal(cached.disagreements[0].deliverable, "D-1");
  assert.equal(cached.brief.supported, false);

  // the next session start reads the cache: the client question was raised today, so the disagreement is next;
  // the new local documents become a fact, and the source folder is watched
  r = await s.run(["check"], { input: hook("s2") });
  let out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.match(out.additionalContext, /^\[ferris\] Local project state and Ferris disagree on D-1 "Taxability matrix": local says not_started/);
  assert.match(out.additionalContext, /For reference.*linked to Ferris: Vertex Rollout.*2 new files/s);
  assert.deepEqual(out.watchPaths, [inbox]);
  assert.equal(out.additionalContext.match(/\[ferris\]/g).length, 2, "one question line, one reference line");

  // then the local update question
  r = await s.run(["check"], { input: hook("s3") });
  out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.match(out.additionalContext, /^\[project-state\] Vertex .*2 new files.*Ask the user whether to update it now/);

  // Cursor gets its own shape
  r = await s.run(["check", "--format", "cursor"], { input: hook("s4") });
  assert.ok(JSON.parse(r.stdout).additional_context.includes("[ferris]"));

  // a resumed session gets no question, only the watched folders
  r = await s.run(["check"], { input: hook("s5", "resume") });
  out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.additionalContext, undefined);
  assert.deepEqual(out.watchPaths, [inbox]);
});

test("the check without a sign-in is the lite one: local findings only, worded as before", async () => {
  const s = sandbox("http://127.0.0.1:9");
  const { inbox } = makeLocalProject(s, "vertex", []);
  assert.equal((await s.run(["watch", "register", "vertex"])).status, 0);
  const r = await s.run(["check"], { input: JSON.stringify({ session_id: "x", source: "startup" }) });
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.match(out.additionalContext, /^\[project-state\] Vertex/);
  assert.doesNotMatch(out.additionalContext, /For reference/);
  assert.deepEqual(out.watchPaths, [inbox]);
});

test("sync: lists first, asks, sends new files, replaces changed ones, and the check offers it when behind", async (t) => {
  const { f, s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  const { inbox } = makeLocalProject(s, "vertex", []);

  // the source folder is read directly: no local update is needed first
  const dry = await s.run(["sync", "vertex", "--dry-run"]);
  assert.match(dry.stdout, /2 new documents .* from vertex would go to Vertex Rollout/);
  assert.equal(f.st.uploads.length, 0);
  const noYes = await s.run(["sync", "vertex"]);
  assert.equal(noYes.status, 1, "off a terminal it needs --yes");
  assert.match(noYes.stderr, /first sync: confirm with --yes/);
  const up = await s.run(["sync", "vertex", "--yes"]);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual(f.st.uploads.map((u) => [u.name, u.project]).sort(), [["kickoff.md", "p-vertex"], ["sow.md", "p-vertex"]]);
  assert.match((await s.run(["sync", "vertex", "--yes"])).stdout, /Ferris has every document/);

  fs.writeFileSync(path.join(inbox, "minutes.md"), "Weekly sync\n");
  const r = await s.run(["check"], { input: JSON.stringify({ session_id: "z", source: "startup" }) });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /^\[ferris\] Local project vertex has updates Ferris does not have yet/);
  await s.run(["sync", "vertex", "--yes"]);
  assert.deepEqual(f.st.uploads.map((u) => u.name).slice(-1), ["minutes.md"], "only the new file");

  // a changed file replaces its document; a file only touched is not sent again
  fs.appendFileSync(path.join(inbox, "minutes.md"), "Second item\n");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(inbox, "sow.md"), later, later);
  const again = await s.run(["sync", "vertex", "--yes"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /replaced 1 that changed/);
  const minutes = f.st.docs.find((d) => d.name === "minutes.md");
  assert.deepEqual(f.st.uploads.at(-1), { name: "minutes.md", project: "p-vertex", replaced: minutes.id });
  assert.equal(f.st.uploads.length, 4);

  // a document deleted in Ferris since: the changed file goes up as a new one
  f.st.docs = f.st.docs.filter((d) => d.name !== "minutes.md");
  fs.appendFileSync(path.join(inbox, "minutes.md"), "Third item\n");
  assert.equal((await s.run(["sync", "vertex", "--yes"])).status, 0);
  assert.equal(f.st.uploads.at(-1).replaced, undefined);
  assert.ok(f.st.docs.some((d) => d.name === "minutes.md"));

  // a file Ferris refuses is reported once and not sent again until it changes; one over 20 MB never leaves
  fs.writeFileSync(path.join(inbox, "broken.md"), "?");
  fs.closeSync(fs.openSync(path.join(inbox, "huge.pdf"), "w"));
  fs.truncateSync(path.join(inbox, "huge.pdf"), 21 * 1024 * 1024);
  const refused = await s.run(["sync", "vertex", "--yes"]);
  assert.match(refused.stderr + refused.stdout, /huge\.pdf is over 20 MB/);
  assert.match(refused.stderr + refused.stdout, /broken\.md not sent: .*could not read it/);
  assert.ok(!f.st.uploads.some((u) => u.name === "huge.pdf"));
  const n = f.st.uploads.length;
  assert.match((await s.run(["sync", "vertex", "--yes"])).stdout, /Ferris has every document/);
  assert.equal(f.st.uploads.length, n, "nothing tried again");


  // too many requests is not a refusal: the file is tried again next time
  fs.writeFileSync(path.join(inbox, "busy.md"), "z");
  assert.equal((await s.run(["sync", "vertex", "--yes"])).status, 1);
  assert.match((await s.run(["sync", "vertex", "--dry-run"])).stdout, /busy\.md/);
  fs.rmSync(path.join(inbox, "busy.md"));

  // a refused sign-in or access stops the run, and the next sync carries on from there
  fs.writeFileSync(path.join(inbox, "locked.md"), "x");
  fs.writeFileSync(path.join(inbox, "notes.md"), "y");
  const stopped = await s.run(["sync", "vertex", "--yes"]);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stderr + stopped.stdout, /Stopped at locked\.md: .*2 documents not sent/);
  assert.ok(!f.st.uploads.some((u) => u.name === "notes.md"), "notes.md comes after locked.md");
  fs.rmSync(path.join(inbox, "locked.md"));
  assert.equal((await s.run(["sync", "vertex", "--yes"])).status, 0);
  assert.ok(f.st.uploads.some((u) => u.name === "notes.md"));
  // files with the same name in other folders: none takes over the document another file holds
  fs.mkdirSync(path.join(inbox, "week1"));
  fs.mkdirSync(path.join(inbox, "week2"));
  fs.writeFileSync(path.join(inbox, "week1", "notes.md"), "Week one\n");
  fs.writeFileSync(path.join(inbox, "week2", "notes.md"), "Week two\n");
  const twins = await s.run(["sync", "vertex", "--yes"]);
  assert.match(twins.stdout + twins.stderr, /notes\.md not sent: another file in this project has the same name; rename one/);
  fs.appendFileSync(path.join(inbox, "week2", "notes.md"), "More\n");
  await s.run(["sync", "vertex", "--yes"]);
  assert.ok(!f.st.uploads.some((u) => u.name === "notes.md" && u.replaced), "a folder's notes.md never replaces another's");

  // a sent file moved into a folder keeps its document: its old record is not "another file"
  fs.mkdirSync(path.join(inbox, "archive"));
  fs.renameSync(path.join(inbox, "sow.md"), path.join(inbox, "archive", "sow.md"));
  const moved = await s.run(["sync", "vertex", "--yes"]);
  assert.match(moved.stdout + moved.stderr, /sow\.md: Ferris already had a document with that name/);
  fs.appendFileSync(path.join(inbox, "archive", "sow.md"), "Signed\n");
  await s.run(["sync", "vertex", "--yes"]);
  const sow = f.st.docs.find((d) => d.name === "sow.md" && d.project === "p-vertex");
  assert.deepEqual(f.st.uploads.at(-1), { name: "sow.md", project: "p-vertex", replaced: sow.id });
});

test("link --sync on: sends what is waiting, then the hooks send new documents in the background and say so once", async (t) => {
  const { f, s } = await signedInWorkspace(t);
  const { inbox } = makeLocalProject(s, "vertex", [["D-1", "Taxability matrix", "not_started"]]);
  assert.equal((await s.run(["watch", "register", "vertex"])).status, 0);
  // off a terminal nothing is sent without an answer
  let r = await s.run(["link", "--project", "vertex"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Documents are not sent until you say so: ferris link --sync on sends the 2 documents waiting/);
  assert.equal(f.st.uploads.length, 0);
  // with no answer the message hook still offers them
  const msg = (prompt) => s.run(["check", "--prompt"], { input: JSON.stringify({ session_id: "s1", cwd: s.ws, prompt }) });
  const ctx = (x) => (x.stdout.trim() ? JSON.parse(x.stdout).hookSpecificOutput.additionalContext : "");
  assert.match(ctx(await msg("hi")), /2 documents in local project vertex are new or changed and not in Ferris \(Vertex Rollout\) yet.*offer `ferris sync vertex`/);

  r = await s.run(["link", "--sync", "on"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /vertex: sent 2 new documents in Vertex Rollout/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8")).auto_sync, true);
  assert.match((await s.run(["status"])).stdout, /Documents go to Ferris on their own/);

  // a new file: the next message starts a background send, and a later one hears what it did, once
  fs.writeFileSync(path.join(inbox, "minutes.md"), "Weekly sync\n");
  assert.doesNotMatch(ctx(await msg("carry on")), /not in Ferris/, "no offer: it is sent instead");
  for (let i = 0; i < 100 && !f.st.uploads.some((u) => u.name === "minutes.md"); i++) await new Promise((ok) => setTimeout(ok, 50));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(s.ws, ".ferris", "cache", "sync-report.json")); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.match(ctx(await msg("next")), /\[ferris\] Documents from local project vertex to Ferris \(Vertex Rollout\): sent 1 new \(minutes\.md\)/);
  assert.doesNotMatch(ctx(await msg("and now")), /Documents from local project/, "told once");

  // the session start no longer raises the local update reminder: Ferris is the project's state
  const start = await s.run(["check"], { input: JSON.stringify({ session_id: "s2", source: "startup", cwd: s.ws }) });
  assert.doesNotMatch(start.stdout, /\[project-state\]/);

  // linking the same project again keeps the answer; a link map keeps the record of sent files
  r = await s.run(["link", "--project", "vertex"]);
  assert.doesNotMatch(r.stdout, /not sent until you say so/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8")).auto_sync, true);
  assert.equal((await s.run(["link", "map", "vertex", "--yes"])).status, 0);
  const rec = JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "projects", "vertex", "link.json"), "utf8"));
  assert.ok(rec.map.length && Object.keys(rec.uploaded).length === 3, "pairs and sent files side by side");

  // a local project linked to another Ferris project is not sent on its own: the yes was for this project
  makeLocalProject(s, "harbor", []);
  assert.equal((await s.run(["link", "--local", "harbor", "--project", "harbor"])).status, 0);
  const before = f.st.uploads.length;
  assert.match((await s.run(["link", "--sync", "on"])).stdout, /New and changed documents now go/);
  assert.equal(f.st.uploads.filter((u) => u.project === "p-other").length, 0);
  assert.equal(f.st.uploads.length, before);

  // off again: back to offering
  assert.match((await s.run(["link", "--sync", "off"])).stdout, /no longer sent on their own/);
  fs.writeFileSync(path.join(inbox, "agenda.md"), "Agenda\n");
  assert.match(ctx(await msg("hello")), /1 document in local project vertex is new or changed/);

  // signed out, nothing goes anywhere: the session start is the local reminder only
  await s.run(["link", "--sync", "on"]).catch(() => {});
  await s.run(["logout"]);
  fs.rmSync(path.join(s.ws, ".ferris", "cache", "sync-running.json"), { force: true });
  const out = await s.run(["check"], { input: JSON.stringify({ session_id: "s3", source: "startup", cwd: s.ws }) });
  assert.match(out.stdout, /\[project-state\]/);
  assert.ok(!fs.existsSync(path.join(s.ws, ".ferris", "cache", "sync-running.json")), "no background send");
  assert.equal((await s.run(["link", "--sync", "on"])).status, 1, "turning it on needs a sign-in");
});

test("install-hook under the CLI makes the session start ferris check, plus an async refresh for Claude Code", async (t) => {
  // without an account the hooks stay the plain project-state ones
  const out = sandbox("http://127.0.0.1:9");
  makeLocalProject(out, "vertex", []);
  assert.equal((await out.run(["watch", "install-hook", "--agent", "claude"])).status, 0);
  const plain = fs.readFileSync(path.join(out.ws, ".claude", "settings.local.json"), "utf8");
  assert.doesNotMatch(plain, /ferris\.js/);
  assert.doesNotMatch(plain, / check --prompt/);

  const { s } = await signedInWorkspace(t);
  makeLocalProject(s, "vertex", []);
  const r = await s.run(["watch", "install-hook", "--agent", "claude", "--agent", "cursor"]);
  assert.equal(r.status, 0, r.stderr);
  const settings = JSON.parse(fs.readFileSync(path.join(s.ws, ".claude", "settings.local.json"), "utf8"));
  const start = settings.hooks.SessionStart.flatMap((e) => e.hooks.map((h) => ({ ...h, matcher: e.matcher })));
  assert.equal(start.length, 2);
  assert.match(start[0].command, /node'? '.*ferris\.js' check 2>\/dev\/null \|\| python3 .*watch\.py'? check 2>\/dev\/null \|\| true$/);
  assert.equal(start[0].matcher, "startup|resume|compact");
  assert.match(start[1].command, /ferris\.js' check --remote 2>\/dev\/null \|\| true$/);
  assert.equal(start[1].async, true);
  assert.match(settings.hooks.FileChanged[0].hooks[0].command, /watch\.py'? file-changed$/);
  assert.ok(settings.hooks.UserPromptSubmit.some((e) => / check --prompt 2>\/dev\/null \|\| true$/.test(e.hooks[0].command)), "each message hears from Ferris");
  // node or the CLI moved (a Node upgrade, a cleared npx cache): the plain check runs instead, with no error
  const moved = spawnSync("sh", ["-c", start[0].command.replace(/^'[^']*'/, "'/nonexistent/node'")], { input: JSON.stringify({ session_id: "m", source: "startup", cwd: s.ws }), encoding: "utf8", cwd: s.ws, env: s.env });
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(moved.stderr, "");
  const cursor = JSON.parse(fs.readFileSync(path.join(s.ws, ".cursor", "hooks.json"), "utf8"));
  assert.match(cursor.hooks.sessionStart[0].command, /ferris\.js' check --format cursor 2>\/dev\/null \|\| python3 .*watch\.py'? check --format cursor 2>\/dev\/null \|\| true$/);
  assert.match((await s.run(["watch", "install-hook", "--agent", "claude"])).stdout, /no change/);
  assert.match((await s.run(["doctor"])).stdout, /reminders on \(this workspace\)|skill (is )?not installed/);
  await s.run(["watch", "uninstall-hook", "--agent", "claude", "--agent", "cursor"]);
  const after = JSON.parse(fs.readFileSync(path.join(s.ws, ".claude", "settings.local.json"), "utf8"));
  assert.equal(after.hooks, undefined, "every entry ferris wrote is gone");
});

test("each message: news from Ferris once, the tasks it names with what the project knows, and unsynced documents", async (t) => {
  const data = sampleData();
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const msg = (prompt, extraEnv) => s.run(["check", "--prompt"], { input: JSON.stringify({ session_id: "s1", cwd: s.ws, prompt }), extraEnv });
  const ctx = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "");

  // the session start reports what is there; messages after it hear only what is new
  assert.equal((await s.run(["check", "--remote"], { input: JSON.stringify({ session_id: "s1", cwd: s.ws }) })).status, 0);
  assert.doesNotMatch(ctx(await msg("hello")), /New in Ferris/);
  assert.ok(fs.existsSync(path.join(s.ws, ".ferris", "cache", "tasks.json")), "the refresh keeps the project's tasks");

  // the user starts on T-1 (after reading it), and news about it comes first
  await s.run(["task", "T-1"]);
  assert.equal((await s.run(["task", "T-1", "--status", "in_progress"])).status, 0);
  data.updates.unshift(
    { type: "assigned", date: "2026-11-12", project_id: "p-vertex", project_name: "Vertex Rollout", task_id: "t4", task_number: 4, title: "Someone else's work", reason: "assigned to you" },
    { type: "comment", date: "2026-11-12", project_id: "p-vertex", project_name: "Vertex Rollout", task_id: "t1", task_number: 1, title: "Map the tax codes", reason: "Sam commented" },
    { type: "comment", date: "2026-11-12", project_id: "p-other", project_name: "Harbor Reporting", task_id: "o1", task_number: 7, title: "Board pack draft", reason: "x" },
  );
  await s.run(["check", "--remote", "--quiet"]); // the background refresh a message starts
  const r = ctx(await msg("ok, carry on"));
  assert.match(r, /^\[ferris\] New in Ferris since the last message: new comment on T-1 "Map the tax codes" \(the task you are on\); you were given T-4 "Someone else's work"\./);
  assert.doesNotMatch(r, /Board pack/, "other projects stay out of a project workspace");
  assert.doesNotMatch(ctx(await msg("and now?")), /New in Ferris/, "heard once");

  // tasks named in the message, with what the project knows; an unknown number says so
  const named = ctx(await msg("what's left on t-2 and task #99? reply in 3 bullets"));
  assert.match(named, /\[ferris\] T-2 "Review the nexus memo" in Vertex Rollout: backlog · due|\[ferris\] T-2 "Review the nexus memo" in Vertex Rollout: backlog/);
  assert.match(named, /\[ferris\] T-99 is not in Vertex Rollout's task list as of/);
  assert.doesNotMatch(named, /T-3\b/, "a bare number is not a task");
  assert.equal((await s.run(["comment", "T-2", "Picking this up"])).status, 0, "a task named in a message counts as read");

  // documents Ferris does not have: offered once per new set
  makeLocalProject(s, "vertex", []);
  await s.run(["watch", "mark", "vertex", "--force", "*"]);
  assert.match(ctx(await msg("hi")), /\[ferris\] 2 documents in local project vertex are new or changed and not in Ferris \(Vertex Rollout\) yet.*offer `ferris sync vertex`/);
  assert.doesNotMatch(ctx(await msg("hi again")), /not in Ferris/);

  // outside a linked workspace, nothing
  const out = await s.run(["check", "--prompt"], { cwd: s.root, input: JSON.stringify({ cwd: s.root, prompt: "T-1" }) });
  assert.equal(out.stdout, "");
});

test("compaction: the summary keeps the project's decisions, and the session is offered a note once", async (t) => {
  const { s } = await signedInWorkspace(t, sampleData());
  const before = await s.run(["watch", "precompact"], { input: JSON.stringify({ session_id: "c1", trigger: "auto", cwd: s.ws }) });
  assert.doesNotMatch(before.stdout, /Ferris project/, "not linked: nothing to keep for Ferris");
  await s.run(["link", "--project", "vertex"]);
  const pre = await s.run(["watch", "precompact"], { input: JSON.stringify({ session_id: "c1", trigger: "auto", cwd: s.ws }) });
  assert.equal(pre.status, 0, pre.stderr);
  assert.match(pre.stdout, /linked to the Ferris project Vertex Rollout\. The summary must keep.*not yet been written to Ferris/);
  const after = (sid) => s.run(["check"], { input: JSON.stringify({ session_id: sid, source: "compact", cwd: s.ws }) });
  const ctx = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "");
  assert.match(ctx(await after("c1")), /\[ferris\] This conversation was just compacted\. .*Vertex Rollout.*offer once.*update for Ferris.*"Keep Ferris informed"/);
  assert.doesNotMatch(ctx(await after("c1")), /update for Ferris/, "once a session");
  assert.match(ctx(await after("c2")), /update for Ferris/, "another session gets its own");
});

test("a cache folder that can't be written only costs requests: task and research still work", async (t) => {
  const { s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  const dir = path.join(s.ws, ".ferris", "cache");
  fs.mkdirSync(dir, { recursive: true });
  for (const n of fs.readdirSync(dir)) fs.rmSync(path.join(dir, n), { force: true });
  fs.chmodSync(dir, 0o500);
  t.after(() => fs.chmodSync(dir, 0o700));

  const task = await s.run(["task", "T-1"]);
  assert.equal(task.status, 0, task.stderr + task.stdout);
  const research = await s.run(["research", "tax codes"]);
  assert.equal(research.status, 0, research.stderr + research.stdout);
  assert.doesNotMatch(research.stdout + research.stderr, /EACCES|Software banks.*(failed|couldn)/i);
});

test("fewer requests: a known T-number needs no task list, --mine reads people once, banks are kept, files skip MCP", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const lists = () => (f.st.taskLists ?? []).length;

  // the first T-1 looks the number up; after that the id is known
  assert.equal((await s.run(["task", "T-1"])).status, 0);
  let n = lists();
  assert.ok(n >= 1);
  assert.equal((await s.run(["comment", "T-1", "Looks good", "--mention", "Sam"])).status, 0);
  assert.equal((await s.run(["task", "T-1", "--status", "in_progress"])).status, 0);
  assert.equal((await s.run(["search", "tax codes", "--task", "T-1"])).status, 0);
  assert.equal(lists(), n, "no task list read for a number already seen");
  // a number never seen is looked up on the board first (issues and approvals only when it is not there), then remembered
  assert.equal((await s.run(["task", "T-3"])).status, 0);
  assert.deepEqual(f.st.taskLists.slice(n).map((q) => q.kind), ["general"]);
  n = lists();
  assert.equal((await s.run(["task", "T-3", "--blockers"])).status, 0);
  assert.equal(lists(), n);

  // the task's files are listed over REST; only a download link needs the MCP tool
  const mcp = f.st.mcpCalls ?? 0;
  assert.equal((await s.run(["download", "T-1"])).status, 0);
  assert.equal(f.st.mcpCalls ?? 0, mcp, "no MCP session to list attachments");

  // --mine: the people once, the task list and the mentions list
  n = lists();
  const actorsBefore = f.st.actorReads ?? 0;
  assert.equal((await s.run(["tasks", "--mine"])).status, 0);
  assert.equal(lists() - n, 2);
  assert.equal((f.st.actorReads ?? 0) - actorsBefore, 1);

  // research keeps the project's bank list for an hour; an empty list is read again, since a bank can be turned on
  const banks = data.banks["p-vertex"];
  data.banks["p-vertex"] = [];
  await s.run(["research", "tax codes"]);
  data.banks["p-vertex"] = banks;
  await s.run(["research", "tax codes"]);
  await s.run(["research", "nexus"]);
  assert.equal(f.st.bankListReads, 2);
});

test("background refresh: plan changes by others in the news, no next actions read, org projects read once", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const refresh = () => s.run(["check", "--remote", "--quiet"]);
  const msg = (prompt) => s.run(["check", "--prompt"], { input: JSON.stringify({ session_id: "s1", cwd: s.ws, prompt }) });
  const ctx = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "");

  await refresh();
  const firstSince = f.st.planChangeQueries.find((q) => q.kind === "milestones").since;
  await refresh();
  assert.ok(f.st.planChangeQueries.filter((q) => q.kind === "milestones").at(-1).since > firstSince, "plan changes are read from the last refresh on");

  // someone moves a milestone date; the user's own goal edit is not news to them
  const now = new Date().toISOString();
  data.planChanges = {
    milestones: [{ id: "c1", milestone_id: "m1", field_name: "target_date", old_value: "2026-12-10", new_value: "2026-12-15", actor_id: "a-sam", created_at: now }],
    project: [{ id: "c2", field_name: "description", old_value: "a", new_value: "b", actor_id: "a-dana", created_at: now }],
  };
  await refresh();
  await refresh();
  await msg("hello"); // hears the session's earlier news
  data.planChanges.workstreams = [{ id: "c3", workstream_id: "w1", field_name: "name", actor_id: "a-sam", created_at: new Date().toISOString() }];
  await refresh();
  const r = ctx(await msg("ok"));
  assert.match(r, /New in Ferris since the last message: in the plan, Sam changed 1 workstream \(name\) \(ferris changes --since 2d\)\./);
  assert.doesNotMatch(r, /milestone|goal/, "heard before, or the user's own");
  assert.doesNotMatch(ctx(await msg("and now?")), /New in Ferris/, "heard once");

  // one change kind down: the others still reach the news
  data.planChangesDown = ["requirements"];
  data.planChanges.deliverables = [{ id: "c4", deliverable_id: "e2", field_name: "status", actor_id: "a-sam", created_at: new Date().toISOString() }];
  await refresh();
  assert.match(ctx(await msg("next?")), /in the plan, Sam changed 1 deliverable \(status\)/);
  data.planChangesDown = [];

  // an organization-only link reads the organization's projects once, not on every refresh
  await s.run(["link", "--org", "acme", "--org-only"]);
  const reads = f.st.projectListReads ?? 0;
  await refresh();
  await refresh();
  assert.equal(f.st.projectListReads, reads + 1);
  assert.ok(!f.st.calls.some((c) => c.endsWith("/next-actions")), "the forecast is off: what to do next is never read");
});

test("background refresh: Ferris down keeps the last good findings; one part down keeps its last value", async (t) => {
  const data = sampleData();
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const refresh = () => s.run(["check", "--remote", "--quiet"]);
  await refresh();
  const good = s.cache("ferris");
  assert.ok(good.updates.length);
  // updates and every change kind down: nothing is written
  data.updatesDown = true;
  data.planChangesDown = ["deliverables", "milestones", "requirements", "workstreams", "project"];
  assert.equal((await refresh()).status, 0);
  assert.equal(s.cache("ferris").fetched_at, good.fetched_at);
  // only the updates down: they keep their last value, marked with when they were read
  data.planChangesDown = [];
  await refresh();
  const now = s.cache("ferris");
  assert.notEqual(now.fetched_at, good.fetched_at);
  assert.deepEqual(now.updates, good.updates);
  assert.equal(now.part_at.updates, good.fetched_at);
});

test("login installs nothing by itself; the ferris skill is added on request and removed by logout; tips nudge to link", async (t) => {
  const { s } = await signedInWorkspace(t);
  const skill = path.join(s.env.CLAUDE_CONFIG_DIR, "skills", "ferris", "SKILL.md");
  assert.ok(!fs.existsSync(skill), "login off a terminal only signs in");
  const add = await s.run(["install", "skill", "ferris"]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /Added the ferris skill/);
  assert.ok(fs.existsSync(skill));
  assert.match(fs.readFileSync(skill, "utf8"), /^---\nname: ferris\n/);
  // a delivery project that has been updated, tips due: signed in and not linked -> the link nudge, not the ad
  makeLocalProject(s, "vertex", []);
  const cfgPath = path.join(s.ws, ".ferris", "projects", "vertex", "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgPath, "utf8")), last_update: "2026-11-10T00:00:00Z" }));
  const tip = await s.run(["watch", "tip", "vertex"]);
  assert.match(tip.stdout, /Link this workspace to your Ferris project.*ferris link/);
  assert.doesNotMatch(tip.stdout, /tryferris\.ai/);
  await s.run(["logout"]);
  assert.ok(!fs.existsSync(skill));
});

test("the actor marked is_you, and REST for updates (no MCP needed)", async (t) => {
  const data = sampleData();
  // names do not match: only is_you can say which actor is the user
  data.members = { "p-vertex": [{ user_id: "user-1", name: "Someone Else" }], "p-other": [] };
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const mine = await s.json(["tasks", "--mine", "--json"]);
  assert.deepEqual(mine.tasks.map((x) => x.task_number).sort(), [1, 2, 3]);
  const ups = await s.json(["updates", "--json"]);
  assert.deepEqual(ups.updates.map((u) => u.task_id), ["t3"]);
  const r = await s.run(["check", "--remote"], { input: JSON.stringify({ session_id: "n1", source: "startup", cwd: s.ws }) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(f.st.calls.includes("GET /ferris/v1/me/recent-updates"));
  assert.ok(!f.st.calls.includes("GET /ferris/v1/projects/p-vertex/next-actions"));
  assert.ok(!f.st.calls.includes("POST /ferris/mcp"), "no MCP session needed");
});

test("per person, not per folder: two workspaces share the brief and what was raised; link warns and lists", async (t) => {
  const data = { ...sampleData(), brief: { for_date: "2026-11-12", headline: "Day", moves: [], projects: [{ project_id: "p-vertex", name: "Vertex Rollout" }], quick_calls: [], coming_up: {} } };
  const { s } = await signedInWorkspace(t, data);
  const ws2 = path.join(s.root, "vertex-again");
  fs.mkdirSync(ws2);
  await s.run(["link", "--project", "vertex"]);
  const second = await s.run(["link", "--project", "vertex"], { cwd: ws2 });
  assert.match(second.stdout, /vertex-work is also linked to Vertex Rollout/);
  const list = await s.json(["link", "list", "--json"]);
  assert.deepEqual(Object.values(list).map((w) => w.project_name), ["Vertex Rollout", "Vertex Rollout"]);

  const hook = (sid, cwd) => s.run(["check", "--remote"], { cwd, input: JSON.stringify({ session_id: sid, source: "startup", cwd }) });
  // the waiting item is raised in the first folder only
  let r = await hook("a1", s.ws);
  assert.match(r.stdout, /waiting on the user/);
  r = await s.run(["check"], { cwd: ws2, input: JSON.stringify({ session_id: "b1", source: "startup", cwd: ws2 }) });
  assert.doesNotMatch(r.stdout, /waiting on the user: a client/, "not raised again in another folder");
  // the brief offered in the other folder is gone once it was opened anywhere
  assert.equal((await s.run(["brief", "--no-prep"], { cwd: ws2 })).status, 0);
  r = await s.run(["check"], { cwd: s.ws, input: JSON.stringify({ session_id: "a2", source: "startup", cwd: s.ws }) });
  assert.doesNotMatch(r.stdout, /has not been opened today/);

  // unlinking drops it from the index
  await s.run(["unlink"], { cwd: ws2 });
  assert.equal(Object.keys(await s.json(["link", "list", "--json"])).length, 1);
});

test("a local project linked on its own: map and sync use its project, not the workspace's", async (t) => {
  const data = sampleData();
  data.deliverables["p-other"] = [{ id: "h1", title: "Board pack", status: "completed" }];
  const { f, s } = await signedInWorkspace(t, data);
  makeLocalProject(s, "harbor", [["D-1", "Board pack", "in_progress"]]);
  // no workspace link yet: linking the local project also links the workspace to the org
  const r = await s.run(["link", "--local", "harbor", "--project", "harbor"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Linked local project harbor to Harbor Reporting/);
  assert.match(r.stdout, /Linked this workspace to Acme Delivery \(whole organization\)/);
  const map = await s.json(["link", "map", "harbor", "--json", "--yes"]);
  assert.equal(map.ferris_project, "Harbor Reporting");
  assert.deepEqual(map.pairs.map((p) => p.ferris_id), ["h1"]);
  await s.run(["watch", "mark", "harbor", "--force", "*"]);
  const up = await s.run(["sync", "harbor", "--yes"]);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual([...new Set(f.st.uploads.map((u) => u.project))], ["p-other"]);
  const st = await s.run(["status"]);
  assert.match(st.stdout, /Local project harbor → Harbor Reporting \(its own link\)/);
  // the check compares it with its own project's deliverables
  await s.run(["check", "--remote"], { input: JSON.stringify({ session_id: "h", source: "startup", cwd: s.ws }) });
  assert.equal(s.cache("ferris").disagreements[0].deliverable, "D-1");
  assert.equal(s.cache("ferris").disagreements[0].project_name, "Harbor Reporting");
  await s.run(["unlink", "--local", "harbor"]);
  assert.match((await s.run(["status"])).stdout, /Local project harbor not linked to a Ferris project/);
});

test("download: a task's attachments listed and saved; published files; no token to the file link; nothing overwritten", async (t) => {
  const { f, s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);

  // no file: the numbered list, also shown on the task itself
  let r = await s.run(["download", "T-1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1\s+sow\.pdf\s+file · SOW/);
  assert.match(r.stdout, /2\s+tax-codes\.xlsx\s+draft · Tax code map · v3 saved after v2 was approved by Sam/);
  assert.match(r.stdout, /ferris download T-1 <number>/);
  const task = await s.json(["task", "T-1", "--json"]);
  assert.equal(task.attachments.length, 3);
  assert.match((await s.run(["task", "T-1"])).stdout, /Attachments[\s\S]*tax-codes\.xlsx\s+draft · Tax code map · v3 saved after v2 was approved by Sam/);

  // by number and by name, into --out; the file link gets no Ferris token
  const out = path.join(s.ws, "files");
  r = await s.run(["download", "T-1", "2", "sow.pdf", "--out", out]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(out, "tax-codes.xlsx"), "utf8"), "draft v3 bytes");
  assert.equal(fs.readFileSync(path.join(out, "sow.pdf"), "utf8"), "statement of work");
  assert.deepEqual(f.st.fileAuth, [null, null]);
  assert.deepEqual(f.st.links.map((l) => [l.tool, l.project_id, l.task_id]), [["get_attachment_download_url", "p-vertex", "t1"], ["get_attachment_download_url", "p-vertex", "t1"]]);

  // an existing file is kept unless --force; a name with path parts stays in the folder
  r = await s.run(["download", "T-1", "1", "--out", out]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sow\.pdf already exists; pass --force/);
  r = await s.run(["download", "T-1", "--all", "--force", "--out", out, "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).files.map((x) => x.filename).sort(), ["evil.txt", "sow.pdf", "tax-codes.xlsx"]);
  assert.equal(fs.readFileSync(path.join(out, "evil.txt"), "utf8"), "published");

  // unknown refs are refused before anything is fetched
  assert.match((await s.run(["download", "T-1", "9"])).stderr, /there is no file 9/);
  assert.match((await s.run(["download", "T-1", "nope.txt"])).stderr, /no file named "nope\.txt"/);
  assert.match((await s.run(["download", "T-5"])).stdout, /T-5 has no attachments/);

  // published files of the project
  r = await s.run(["download", "artifact"]);
  assert.match(r.stdout, /1\s+integration-design\.docx\s+Integration design/);
  r = await s.run(["download", "artifact", "Status report"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(s.ws, "status.pdf"), "utf8"), "status bytes");
  assert.equal(f.st.links.at(-1).tool, "get_artifact_download_url");
});

test("download: an expired link says so and leaves no partial file", async (t) => {
  const data = sampleData();
  data.expiredLinks = true;
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const r = await s.run(["download", "T-1", "1"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not download sow\.pdf \(410\): This link has expired/);
  assert.deepEqual(fs.readdirSync(s.ws).filter((n) => n.includes("sow")), [], "no file and no partial file");
  const j = await s.run(["download", "T-1", "--all", "--json"]);
  assert.equal(j.status, 1);
  assert.deepEqual(JSON.parse(j.stdout), { files: [], error: "could not download sow.pdf (410): This link has expired. Ask Ferris for a new link." });
});

test("plan: milestones, deliverables by workstream with progress notes, requirements", async (t) => {
  const { s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["plan"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Milestones[\s\S]*Go-live\s+planned · Dec 15 · client date[\s\S]*On track if the field list lands/);
  assert.match(r.stdout, /Integration\n\s+1\s+Integration design\s+in progress · due Dec 10\n\s+↳ Waiting on the ERP field list\./);
  assert.match(r.stdout, /Tax content\n\s+2\s+Taxability matrix\s+completed/);
  assert.doesNotMatch(r.stdout, /Old scope/, "cancelled deliverables are left out");
  assert.match(r.stdout, /Requirements\s+1 done · 1 confirmed/);
  const j = await s.json(["plan", "--json"]);
  assert.deepEqual(j.deliverables.map((d) => d.id), ["e2", "e1"]);

});

test("deps: requirements, the deliverables that meet them, milestones and task counts", async (t) => {
  const data = sampleData();
  data.projects[0].description = "Tax every product Meridian sells, posted to the ERP.\nMore detail.";
  data.deliverables["p-vertex"][0].requirement_ids = ["r1", "r2"];
  data.deliverables["p-vertex"][1].requirement_ids = ["r2"];
  data.deliverables["p-vertex"].push({ id: "e4", title: "Training deck", status: "pending" });
  data.tasks["p-vertex"][0].deliverable_id = "e2";
  data.tasks["p-vertex"][4].deliverable_id = "e2";
  data.tasks["p-vertex"][1].deliverable_id = "e1";
  data.tasks["p-vertex"][1].status = "completed";
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);

  let r = await s.run(["deps"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Goal: Tax every product Meridian sells, posted to the ERP\.\n/);
  assert.match(r.stdout, /○\s+1\s+Tax every taxable product\s+confirmed\n\s+└─ ✓ Taxability matrix\s+completed · due Nov 20 · 1\/1 tasks/);
  assert.match(r.stdout, /✓\s+2\s+Post tax to the ERP\s+met Nov 25\n\s+├─ ✓ Taxability matrix\s+\(above\)\n\s+└─ ◐ Integration design\s+in progress · due Dec 10 · 1\/2 tasks · → Go-live Dec 15/);
  assert.match(r.stdout, /Not tied to a requirement\n\s+└─ ○ Training deck\s+pending · no tasks/);
  assert.doesNotMatch(r.stdout, /Old scope/, "cancelled deliverables are left out");

  r = await s.run(["deps", "--open"]);
  assert.match(r.stdout, /Tax every taxable product\s+confirmed\n\s+└─ no deliverable meets it yet/, "completed deliverables are left out");
  assert.doesNotMatch(r.stdout, /Post tax to the ERP/, "met requirements are left out");

  const j = await s.json(["deps", "--requirement", "2", "--json"]);
  assert.equal(j.project.goal, "Tax every product Meridian sells, posted to the ERP.");
  assert.deepEqual(j.requirements.map((x) => x.id), ["r2"]);
  assert.deepEqual(j.requirements[0].deliverables.map((d) => [d.id, d.tasks]), [["e1", { done: 1, total: 1 }], ["e2", { done: 1, total: 2 }]]);
  assert.deepEqual(j.unlinked_deliverables, [], "one requirement shows only its own deliverables");
  assert.equal((await s.run(["deps", "--requirement", "nope"])).status, 1);
});

test("deliverable, milestone, requirement: show one, change status and dates as you, point cancelling at --cancel", async (t) => {
  const { f, s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["deliverable", "1"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Integration design\n\s+in progress · due Dec 10 · workstream Integration/);
  assert.match(r.stdout, /Where it stands[\s\S]*ERP field list/);
  r = await s.run(["deliverable", "integration", "--status", "blocked", "--due", "2026-12-20"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Integration design: status blocked, due 2026-12-20/);
  assert.deepEqual(f.st.planPatches.at(-1), { kind: "deliverables", id: "e2", status: "blocked", due_date: "2026-12-20" });
  assert.match((await s.run(["deliverable", "1", "--due", "none"])).stdout, /due cleared/);
  assert.equal(f.st.planPatches.at(-1).due_date, null);
  assert.match((await s.run(["deliverable", "1", "--status", "cancelled"])).stderr, /cancel a deliverable with --cancel/);
  assert.match((await s.run(["deliverable", "1", "--due", "Dec 20"])).stderr, /--due must be a date like/);
  assert.match((await s.run(["deliverable", "a"])).stderr, /"a" matches 2 deliverables/);

  r = await s.run(["milestone", "go-live", "--status", "missed", "--date", "2027-01-10"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.planPatches.at(-1), { kind: "milestones", id: "m1", status: "missed", target_date: "2027-01-10" });
  assert.match((await s.run(["milestone", "1", "--status", "met-ish"])).stderr, /milestone status must be one of: planned, in_progress, met, missed/);

  r = await s.run(["requirement", "tax every", "--done", "--date", "2026-12-01"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /done \(met 2026-12-01\)/);
  assert.deepEqual(f.st.planPatches.at(-1), { kind: "requirements", id: "r1", status: "done", met_at: "2026-12-01" });
  assert.match((await s.run(["requirement"])).stdout, /2\s+Post tax to the ERP\s+done · met Nov 25/);
});

test("task new and edits: deliverable, owner, due date, cancel with a reason; tasks by deliverable; people", async (t) => {
  const { f, s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["task", "new", "Send", "the", "field", "list", "--deliverable", "integration", "--owner", "me", "--due", "2026-12-05", "--priority", "high"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Created T-105 Send the field list/);
  assert.deepEqual(f.st.created.at(-1), { title: "Send the field list", priority: "high", due_date: "2026-12-05", deliverable_id: "e2", assignees: [{ actor_id: "a-dana", raci_role: "responsible" }] });
  // the creator can change it right away; someone else's task must be read first
  r = await s.run(["task", "T-105", "--owner", "sam", "--due", "2026-12-08"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.patches.at(-1), { task_id: "t-new-6", due_date: "2026-12-08", assignees: [{ actor_id: "a-sam", raci_role: "responsible" }] });
  // none clears the due date or the deliverable; an impossible date is refused before anything is sent
  r = await s.run(["task", "T-105", "--due", "none"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.patches.at(-1), { task_id: "t-new-6", due_date: null });
  assert.match(r.stdout, /T-105 due cleared/);
  r = await s.run(["task", "T-105", "--deliverable", "none"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.patches.at(-1), { task_id: "t-new-6", deliverable_id: null });
  await s.run(["task", "T-105", "--deliverable", "integration"]);
  assert.match((await s.run(["task", "T-105", "--due", "2026-02-30"])).stderr, /--due must be a date/);
  assert.match((await s.run(["task", "T-2", "--priority", "low"])).stderr, /read T-2 first/);
  await s.run(["task", "T-2"]);
  assert.match((await s.run(["task", "T-2"])).stdout, /T-2/);
  r = await s.run(["task", "T-2", "--status", "cancelled", "--reason", "Meridian dropped the memo"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.patches.at(-1), { task_id: "t2", status: "cancelled", reason: "Meridian dropped the memo" });
  assert.match((await s.run(["task", "T-2", "--owner", "nobody"])).stderr, /no one in Vertex Rollout matches "nobody"/);
  assert.match((await s.run(["task", "new", "x", "--status", "completed"])).stderr, /a new task starts open/);

  const mine = await s.json(["tasks", "--deliverable", "integration", "--json"]);
  assert.deepEqual(mine.tasks.map((x) => x.task_number), [105]);
  assert.match((await s.run(["task", "T-105"])).stdout, /deliverable Integration design/);

  r = await s.run(["people"]);
  assert.match(r.stdout, /Team\n\s+Dana Dev\s+you\n\s+Sam\n\s+Ferris agents\n\s+Dana Dev/);
});

test("a deliverable map saved before the rename (epic_id) still finds disagreements", async (t) => {
  const { s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  const { pdir } = makeLocalProject(s, "vertex", [["D-1", "Taxability matrix", "not_started"]]);
  fs.writeFileSync(path.join(pdir, "link.json"), JSON.stringify({ ferris_project_id: "p-vertex", ferris_project_name: "Vertex Rollout", map: [{ deliverable: "D-1", deliverable_title: "Taxability matrix", epic_id: "e1", epic_title: "Taxability matrix" }] }));
  await s.run(["check", "--remote"], { input: JSON.stringify({ session_id: "o", source: "startup", cwd: s.ws }) });
  const d = s.cache("ferris").disagreements[0];
  assert.deepEqual([d.deliverable, d.ferris_id, d.ferris], ["D-1", "e1", "completed"]);
});

test("plan numbers mean the same deliverable everywhere; --owner keeps the others on the task", async (t) => {
  const data = sampleData();
  data.tasks["p-vertex"][1].assignees = [{ actor_id: "a-sam", raci_role: "responsible" }, { actor_id: "a-dana", raci_role: "consulted" }];
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  // `ferris plan` shows Integration design as 1 (its workstream sorts first), even though it is due later
  assert.match((await s.run(["plan"])).stdout, /1\s+Integration design/);
  await s.run(["task", "new", "Draft", "the", "mapping", "--deliverable", "1"]);
  assert.equal(f.st.created.at(-1).deliverable_id, "e2");
  assert.deepEqual((await s.json(["tasks", "--deliverable", "1", "--json"])).tasks.map((x) => x.deliverable_id), ["e2"]);

  await s.run(["task", "T-2"]);
  const r = await s.run(["task", "T-2", "--owner", "me"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.patches.at(-1).assignees, [{ actor_id: "a-dana", raci_role: "responsible" }], "Dana becomes the Responsible; Sam was the Responsible and is replaced");
  data.tasks["p-vertex"][2].assignees = [{ actor_id: "a-sam", raci_role: "responsible" }, { actor_id: "a-bot", raci_role: "informed" }];
  await s.run(["task", "T-3"]);
  await s.run(["task", "T-3", "--owner", "me"]);
  assert.deepEqual(f.st.patches.at(-1).assignees, [{ actor_id: "a-dana", raci_role: "responsible" }, { actor_id: "a-bot", raci_role: "informed" }]);

  assert.match((await s.run(["requirement", "1", "--done", "--date", "none"])).stderr, /--done needs a date/);
  assert.match((await s.run(["requirement", "1", "--status", "done"])).stderr, /use --done/);
});

test("a cancelled task can still be read; download --json stays JSON when there is nothing to save", async (t) => {
  const { s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  await s.run(["task", "T-2"]);
  assert.equal((await s.run(["task", "T-2", "--status", "cancelled", "--reason", "Dropped"])).status, 0);
  const r = await s.run(["task", "T-2"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cancelled/);
  assert.deepEqual(JSON.parse((await s.run(["download", "T-5", "--all", "--json"])).stdout), { files: [] });
  await s.run(["download", "T-1", "1"]);
  const again = await s.run(["download", "T-1", "1", "--json"]);
  assert.equal(again.status, 1);
  assert.match(JSON.parse(again.stdout).error, /already exists; pass --force/);
});

test("tasks: every page is read although the task list has no has_more", async (t) => {
  const data = sampleData();
  for (let i = 0; i < 205; i++) data.tasks["p-vertex"].push({ id: `bulk${i}`, task_number: 1000 + i, title: `Bulk ${i}`, status: "pending", assignees: [], created_by_actor_id: "x" });
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  assert.equal((await s.json(["tasks", "--json"])).count, 209);
});

test("in Cursor, the background refresh still fetches and caches Ferris's findings", async (t) => {
  const { s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  assert.equal((await s.run(["watch", "install-hook", "--agent", "cursor"])).status, 0);
  const env = { extraEnv: { CURSOR_PROJECT_DIR: s.ws }, input: JSON.stringify({ session_id: "c1", source: "startup", cwd: s.ws }) };
  // the imported Claude Code copy of the session start stays quiet next to the native Cursor hook...
  assert.equal((await s.run(["check"], env)).stdout, "");
  // ...but the refresh it starts is not a session start: it fetches
  assert.equal((await s.run(["check", "--remote", "--quiet"], env)).status, 0);
  assert.equal(s.cache("ferris").link_key, "org-1:p-vertex");
});

test("task references in a message: at the end of a sentence too, not inside other words", () => {
  assert.deepEqual(taskRefs("what is the status of T-12."), [12]);
  assert.deepEqual(taskRefs("look at task 7. And t-3?"), [7, 3]);
  assert.deepEqual(taskRefs("move the worker to a t3.large, version t1.5"), []);
});

test("next steps: built from the result's own names and numbers, quoted when they need it", async () => {
  const { arg, cmd, nextList } = await import("../src/ferris/next.js");
  assert.equal(cmd("deliverable", arg("Integration design")), 'ferris deliverable "Integration design"');
  assert.equal(cmd("task", "T-3", "--commit"), "ferris task T-3 --commit");
  assert.equal(arg('say "hi" $HOME'), '"say \\"hi\\" \\$HOME"');
  assert.deepEqual(nextList([null, { command: "ferris plan", why: "a" }, { command: "ferris plan", why: "b" }]), [{ command: "ferris plan", why: "a" }]);
});

test("tasks --planned / --committed: the filter is sent, planned tasks are tagged, next is to commit one", async (t) => {
  const data = sampleData();
  data.tasks["p-vertex"][1].commitment = "planned";
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["tasks"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-2\s+Review the nexus memo\s+planned medium/);
  assert.doesNotMatch(r.stdout, /Map the tax codes\s+planned/);
  // --commit needs the task read first, so the step is the read; the read's own next step is --commit
  assert.match(r.stdout, /Next: ferris task T-2  Ferris planned it: read it, then --commit/);
  const j = await s.json(["tasks", "--planned", "--json"]);
  assert.deepEqual(j.tasks.map((x) => x.ref), ["T-2"]);
  assert.deepEqual(j.next[0], { command: "ferris task T-2", why: "Ferris planned it: read it, then --commit" });
  assert.ok(f.st.calls.includes("GET /ferris/v1/projects/p-vertex/tasks"));
  const c = await s.json(["tasks", "--committed", "--json"]);
  assert.ok(!c.tasks.some((x) => x.ref === "T-2"));
  assert.match((await s.run(["tasks", "--planned", "--committed"])).stderr, /--planned or --committed, not both/);
});

test("task --commit: read first, commits as you, says so when already committed", async (t) => {
  const data = sampleData();
  data.tasks["p-vertex"][1].commitment = "planned";
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  assert.match((await s.run(["task", "T-2", "--commit"])).stderr, /read T-2 first/);
  const read = await s.json(["task", "T-2", "--json"]);
  assert.equal(read.next[0].command, "ferris task T-2 --commit");
  let r = await s.run(["task", "T-2", "--commit"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-2 committed, as you/);
  assert.deepEqual(f.st.commits, ["t2"]);
  r = await s.run(["task", "T-2", "--commit"]);
  assert.match(r.stdout, /T-2 is already committed/);
  assert.deepEqual(f.st.commits, ["t2"], "no second commit");
  assert.match((await s.run(["task", "T-2", "--commit", "--status", "review"])).stderr, /each go on their own/);
  assert.match((await s.run(["task", "T-77", "--commit"])).stderr, /T-77 is not a task in Vertex Rollout/);
});

test("task --blockers: what it waits on and what it blocks, as T-numbers with titles", async (t) => {
  const data = sampleData();
  data.taskRelations = [
    { id: "r1", source_task_id: "t3", target_task_id: "t1", relation_type: "blocks" },
    { id: "r2", source_task_id: "t1", target_task_id: "t5", relation_type: "is_blocked_by" },
    { id: "r3", source_task_id: "t1", target_task_id: "t2", relation_type: "blocks" },
    { id: "r4", source_task_id: "t4", target_task_id: "t1", relation_type: "relates_to" },
  ];
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const r = await s.run(["task", "T-1", "--blockers"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Waits on\s+2\n\s+T-3\s+Confirm go-live date\s+pending\n\s+T-5\s+Done already\s+completed · done/);
  assert.match(r.stdout, /Blocks\s+1\n\s+T-2\s+Review the nexus memo/);
  assert.match(r.stdout, /Related\n\s+T-4\s+Someone else's work\s+pending · relates to/);
  const j = await s.json(["task", "T-1", "--blockers", "--json"]);
  assert.deepEqual(j.waits_on.map((x) => x.task_number), [3, 5]);
  assert.equal(j.next[0].command, "ferris task T-3", "the open one it waits on, not the done one");
});

test("task --history: changes newest first with names; --since sent as a date", async (t) => {
  const data = sampleData();
  data.taskChanges.t1 = [
    { id: "c2", task_id: "t1", field_name: "status", old_value: "pending", new_value: "in_progress", actor_id: "a-sam", created_at: "2026-12-02T15:04:00Z" },
    { id: "c1", task_id: "t1", field_name: "due_date", old_value: null, new_value: "2026-11-20", actor_id: "a-dana", created_at: "2026-11-20T09:00:00Z" },
  ];
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["task", "T-1", "--history"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Dec 2 \d\d:\d\d\s+Sam · status pending → in progress/);
  assert.match(r.stdout, /Dana Dev · due date \(none\) → Nov 20/);
  r = await s.run(["task", "T-1", "--history", "--since", "2026-12-01"]);
  assert.doesNotMatch(r.stdout, /due date/);
  // the start of that day here, as a timestamp: the server compares since with timestamps
  assert.equal(f.st.changeQueries.at(-1).since, new Date("2026-12-01T00:00:00").toISOString());
  await s.run(["task", "T-1", "--history", "--since", "7d"]);
  assert.match(f.st.changeQueries.at(-1).since, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
  assert.match((await s.run(["task", "T-1", "--history", "--since", "soon"])).stderr, /--since takes a date/);
  assert.match((await s.run(["task", "T-1", "--since", "7d"])).stderr, /--since goes with --history/);
});

test("attach: read first, size checked locally, multipart with the label", async (t) => {
  const { f, s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  const file = path.join(s.ws, "field-list.csv");
  fs.writeFileSync(file, "field,type\nsku,string\n");
  assert.match((await s.run(["attach", "T-1", "field-list.csv"])).stderr, /read T-1 first/);
  await s.run(["task", "T-1"]);
  let r = await s.run(["attach", "T-1", "field-list.csv", "--label", "ERP fields"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Attached field-list.csv to T-1 · ERP fields/);
  assert.deepEqual(f.st.attached.map(({ bytes, ...a }) => a), [{ task_id: "t1", name: "field-list.csv", label: "ERP fields" }]);
  assert.match((await s.run(["attach", "T-1", "nope.pdf"])).stderr, /nope.pdf does not exist/);
  const big = path.join(s.ws, "big.bin");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, 51 * 1024 * 1024);
  r = await s.run(["attach", "T-1", "big.bin"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /big.bin is 51.0 MB; Ferris takes files up to 50 MB/);
  assert.equal(f.st.attached.length, 1, "nothing sent");
  const j = await s.json(["attach", "T-1", "field-list.csv", "--json"]);
  assert.equal(j.filename, "field-list.csv");
  assert.equal(j.next[0].command, "ferris task T-1");
});

test("changes: every plan kind since a date, items named, newest first, a failing kind reported", async (t) => {
  const data = sampleData();
  data.planChanges = {
    deliverables: [{ id: "x1", deliverable_id: "e2", field_name: "status", old_value: "pending", new_value: "in_progress", actor_id: "a-sam", created_at: "2026-12-01T10:00:00Z" }],
    milestones: [{ id: "x2", milestone_id: "m1", field_name: "target_date", old_value: "2026-12-10", new_value: "2026-12-15", actor_id: "a-dana", created_at: "2026-12-02T10:00:00Z" }],
    project: [{ id: "x3", field_name: "description", old_value: null, new_value: "Tax every product " + "x".repeat(200), actor_id: "a-dana", created_at: "2026-11-30T10:00:00Z" }],
  };
  data.planChangesDown = ["workstreams"];
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["changes", "--since", "2026-11-28"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.planChangeQueries.map((q) => q.kind).sort(), ["deliverables", "milestones", "project", "requirements", "workstreams"]);
  assert.ok(f.st.planChangeQueries.every((q) => q.since === new Date("2026-11-28T00:00:00").toISOString()));
  assert.match(r.stdout, /Dana Dev · milestone "Go-live": target date Dec 10 → Dec 15\n.*Sam · deliverable "Integration design": status pending → in progress\n.*project: goal set\n\s+Tax every product x+\n/);
  assert.match(r.stdout, /workstream changes could not be read/);
  assert.match(r.stdout, /Task changes: ferris updates \(yours\), ferris task T-n --history/);
  // the fixtures are dated: a window that starts before them keeps this test from expiring
  const j = await s.json(["changes", "--since", "2026-11-28", "--kind", "milestones,deliverable", "--json"]);
  assert.deepEqual(j.kinds, ["milestones", "deliverables"]);
  assert.deepEqual(j.changes.map((c) => c.item_name), ["Go-live", "Integration design"]);
  assert.deepEqual(j.next.slice(0, 2).map((n) => n.command), ["ferris milestone Go-live", 'ferris deliverable "Integration design"']);
  assert.match((await s.run(["changes", "--kind", "tasks"])).stderr, /task changes: ferris task T-n --history/);
});

test("research: project, each software bank and the organization, grouped; a refused source stays in its group", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["research", "tax", "codes", "--org"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Project: Vertex Rollout\s+1\n\s+· Marco owns the tax codes.*\n\s+Kickoff notes\n/);
  assert.match(r.stdout, /Software: Vertex O Series\s+1\n\s+· Tax codes map to product classes.*\n\s+Vertex docs: Tax codes\n/);
  assert.match(r.stdout, /Organization: Acme Delivery\s+1\n\s+· Our tax practice/);
  assert.deepEqual(f.st.bankSearches[0], { query: "tax codes", bank: "vertex-docs", limit: "5" });
  assert.deepEqual(f.st.orgSearches[0], { org: "org-1", query: "tax codes", limit: "5" });

  data.orgContextDenied = true;
  r = await s.run(["research", "tax codes", "--org"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Organization: Acme Delivery\s*\n\s+! could not search it: .*\(403\): Organization members only/);
  const j = await s.json(["research", "tax codes", "--bank", "Vertex O Series", "--json"]);
  assert.deepEqual(j.groups.map((g) => g.source), ["project", "bank:vertex-docs"]);
  assert.equal(j.next[0].command, 'ferris research "tax codes" --org');
});

test("no forecast: the command is gone and milestones don't point to it", async (t) => {
  const { s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  const r = await s.run(["forecast"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown command "forecast"/);
  assert.doesNotMatch((await s.run(["--help"])).stdout, /forecast/);
  const list = await s.json(["milestone", "--json"]);
  assert.ok(!list.next.some((n) => /forecast/.test(n.command)));
  const one = await s.json(["milestone", "Go-live", "--json"]);
  assert.ok(!one.next.some((n) => /forecast/.test(n.command)));
});

test("invite, people add, contact add: the right ids and bodies; already there is said, not repeated", async (t) => {
  const data = sampleData();
  data.projects[0].account_id = "acc-1";
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["invite", "new@example.test", "--role", "viewer"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.invites, [{ org: "org-1", email: "new@example.test", role: "viewer" }]);
  assert.match(r.stdout, /Next: ferris people add new@example.test/);
  assert.match((await s.run(["invite", "not-an-email"])).stderr, /is not an email address/);
  assert.match((await s.run(["invite", "a@b.example", "--role", "boss"])).stderr, /--role takes member, admin, viewer/);

  r = await s.run(["people", "add", "riley"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Added Riley Park to Vertex Rollout/);
  assert.deepEqual(f.st.memberAdds, [{ project: "p-vertex", user_id: "user-2" }]);
  assert.match((await s.run(["people", "add", "dev@example.test"])).stdout, /Dana Dev is already on Vertex Rollout/);
  assert.match((await s.run(["people", "add", "who@example.test"])).stderr, /invite them first: ferris invite who@example.test/);

  r = await s.run(["contact", "add", "Jordan", "Lee"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.projectContacts, [{ project: "p-vertex", account_contact_id: "ac-1" }]);
  r = await s.run(["contact", "add", "Avery Stone", "--email", "avery@meridian.example", "--title", "Controller"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.newContacts, [{ account: "acc-1", first_name: "Avery", last_name: "Stone", project_id: "p-vertex", email: "avery@meridian.example", title: "Controller" }]);
  assert.match((await s.run(["contact", "add", "Avery"])).stderr, /a first and last name/);
});

test("project goal and project new: goal read and set; a new draft is created, linked here and opened", async (t) => {
  const data = sampleData();
  data.projects[0].description = "Tax every product.";
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["project", "goal"]);
  assert.match(r.stdout, /Vertex Rollout · goal\n\s+Tax every product\./);
  r = await s.run(["project", "goal", "Tax every product and post it to the ERP"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.projectPatches, [{ id: "p-vertex", description: "Tax every product and post it to the ERP" }]);

  assert.match((await s.run(["project", "new", "Phase Two", "--client", "nobody"])).stderr, /no client company in Acme Delivery matches "nobody" \(Meridian\)/);
  r = await s.run(["project", "new", "Phase", "Two", "--client", "meridian", "--description", "Second wave"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.newProjects, [{ organization_id: "org-1", name: "Phase Two", description: "Second wave", account_id: "acc-1" }]);
  assert.match(r.stdout, /Created Phase Two · draft · Acme Delivery/);
  assert.match(r.stdout, /Linked this workspace to it \(was Vertex Rollout\)/);
  assert.match(r.stdout, /app\/projects\/p-new-1/);
  assert.match(r.stdout, /kickoff is confirmed in the app/);
  const link = JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8"));
  assert.equal(link.project_id, "p-new-1");
  assert.equal(link.project_name, "Phase Two");
  for (let i = 0; i < 50 && !f.st.calls.includes("GET /app/projects/p-new-1"); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.ok(f.st.calls.includes("GET /app/projects/p-new-1"), "the browser was sent to the app");

  // a workspace with a local project: --sync on sends its documents as the kickoff's files before the app opens
  const { inbox, pdir } = makeLocalProject(s, "phase", []);
  r = await s.run(["project", "new", "Phase Three", "--sync", "on"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /phase: sent 2 new documents in Phase Three/);
  assert.deepEqual(f.st.uploads.map((u) => [u.name, u.project, u.kickoff]).sort(), [["kickoff.md", "p-new-2", true], ["sow.md", "p-new-2", true]]);
  for (let i = 0; i < 50 && !f.st.calls.includes("GET /app/projects/p-new-2"); i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.ok(f.st.calls.lastIndexOf("POST /ferris/v1/documents") < f.st.calls.indexOf("GET /app/projects/p-new-2"), "sent before the app opened");
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8")).auto_sync, true);

  // another new project for the same folder: every file goes to it, and the record moves with it. A file stored
  // whose kickoff step failed is sent again on the same document, with the kickoff
  fs.writeFileSync(path.join(inbox, "late.md"), "Late notes\n");
  f.st.uploads = [];
  r = await s.run(["project", "new", "Phase Four", "--sync", "on"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /phase: sent 3 new documents in Phase Four/);
  assert.doesNotMatch(r.stdout + r.stderr, /linked to another project meanwhile/);
  const late = f.st.docs.find((d) => d.name === "late.md" && d.project === "p-new-3");
  assert.deepEqual(f.st.uploads.filter((u) => u.name === "late.md"), [{ name: "late.md", project: "p-new-3", stored: true }, { name: "late.md", project: "p-new-3", replaced: late.id, kickoff: true }]);
  const record = JSON.parse(fs.readFileSync(path.join(pdir, "link.json"), "utf8"));
  assert.equal(record.ferris_project_id, "p-new-3");
  assert.deepEqual(Object.keys(record.uploaded).map((p) => path.basename(p)).sort(), ["kickoff.md", "late.md", "sow.md"]);
  assert.equal(record.uploaded[path.join(inbox, "late.md")].document_id, late.id);
});

test("cancel: says what will be cancelled, needs --yes off a terminal, then cancels as you", async (t) => {
  const { f, s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["deliverable", "integration", "--cancel"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /This cancels the deliverable Integration design\s+\(in progress · due Dec 10\)/);
  assert.match(r.stderr, /cancelling needs --yes when no one can be asked/);
  assert.equal(f.st.planDeletes, undefined);
  r = await s.run(["deliverable", "integration", "--cancel", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Cancelled the deliverable Integration design, as you/);
  assert.deepEqual(f.st.planDeletes, [{ kind: "deliverables", id: "e2" }]);
  const j = await s.json(["milestone", "go-live", "--cancel", "--yes", "--json"]);
  assert.equal(j.cancelled, true);
  assert.deepEqual(f.st.planDeletes.at(-1), { kind: "milestones", id: "m1" });
  assert.equal(j.next[0].command, "ferris plan");
  assert.match((await s.run(["milestone", "1", "--cancel", "--status", "met"])).stderr, /--cancel goes on its own/);
  r = await s.run(["requirement", "1", "--status", "withdrawn"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.st.planPatches.at(-1), { kind: "requirements", id: "r1", status: "withdrawn" });
  assert.match((await s.run(["requirement", "1", "--status", "cancelled"])).stderr, /withdrawn, not cancelled/);
});

test("what is left: deliverable links, milestone and requirement blocks with owners, blocked waits and people", async (t) => {
  const data = sampleData();
  const tasks = data.tasks["p-vertex"];
  tasks[0].deliverable_id = "e2"; // T-1 in progress, Dana responsible
  tasks[2].deliverable_id = "e2"; // T-3 pending, Sam
  tasks[2].status = "blocked";
  tasks[2].commitment = "planned";
  tasks[4].deliverable_id = "e2"; // T-5 completed
  data.taskRelations = [{ id: "r1", source_task_id: "t3", target_task_id: "t4", relation_type: "is_blocked_by" }];
  data.deliverableRelations = [{ id: "d1", source_deliverable_id: "e1", target_deliverable_id: "e2", relation_type: "blocks" }];
  data.deliverables["p-vertex"][0].status = "in_progress";
  data.deliverables["p-vertex"][1].requirement_ids = ["r1"];
  data.requirements["p-vertex"][0].acceptance_criteria = "Every SKU has a tax code.";
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);

  let r = await s.run(["deliverable", "integration"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Waits on Taxability matrix \(in progress\)/);
  assert.match(r.stdout, /Tasks 1\/3 done\n\s+Open tasks 2/);
  assert.match(r.stdout, /T-1\s+Map the tax codes\s+in progress · Nov 20 · Dana Dev/);
  assert.match(r.stdout, /T-3\s+Confirm go-live date\s+planned blocked · Sam\n\s+waits on T-4 Someone else's work \(pending\)/);
  assert.match(r.stdout, /People: Dana Dev 1 · Sam 1/);
  assert.deepEqual(f.st.relationReads, ["t3"], "relations only for the blocked task");
  assert.match(r.stdout, /Next: ferris deliverable "Taxability matrix"/);

  r = await s.run(["milestone", "go-live"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Go-live\n\s+planned · target Dec 15 · client date · (\d+ days? (left|past)|today)/);
  assert.match(r.stdout, /What is left\s+1 deliverable\n\n\s+Integration design\s+in progress · due Dec 10 · 1\/3 tasks done/);
  assert.match(r.stdout, /Next: ferris task T-3 --blockers/);
  const mj = await s.json(["milestone", "go-live", "--json"]);
  assert.deepEqual(mj.deliverables[0].open_tasks.map((x) => [x.ref, x.owner_name]), [["T-1", "Dana Dev"], ["T-3", "Sam"]]);
  assert.deepEqual(mj.deliverables[0].open_tasks[1].waits_on.map((x) => x.ref), ["T-4"]);
  assert.deepEqual(mj.next.map((n) => n.command).slice(0, 2), ["ferris task T-3 --blockers", "ferris task T-3"]);

  r = await s.run(["requirement", "tax every"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Acceptance criteria\n\s+Every SKU has a tax code\./);
  assert.match(r.stdout, /Integration design\s+in progress · due Dec 10 · 1\/3 tasks done/);
  assert.match((await s.run(["requirement", "post tax"])).stdout, /No deliverable meets it yet/);

  // deps marks the deliverable that waits on an unfinished one; one relations call per deliverable shown
  f.st.deliverableRelationReads = [];
  r = await s.run(["deps"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /! Integration design\s+in progress · due Dec 10 · 1\/3 tasks · → Go-live Dec 15\s+waits on Taxability matrix/);
  assert.deepEqual([...f.st.deliverableRelationReads].sort(), ["e1", "e2"]);
  const dj = await s.json(["deps", "--json"]);
  assert.deepEqual(dj.requirements[0].deliverables[0].blocked_by.map((x) => x.title), ["Taxability matrix"]);
  assert.deepEqual(dj.next[0], { command: 'ferris deliverable "Integration design"', why: "waits on Taxability matrix" });
});

test("deps: a deliverable whose requirements are withdrawn is listed as not tied, not dropped; --open leaves out one for a met requirement", () => {
  const plan = {
    requirements: [{ id: "r1", title: "Old ask", status: "withdrawn" }, { id: "r2", title: "Met ask", status: "done" }],
    deliverables: [{ id: "d1", title: "Still going", status: "in_progress", requirement_ids: ["r1"] }, { id: "d2", title: "Also going", status: "in_progress", requirement_ids: ["r2"] }],
    milestones: [],
    tasks: [],
  };
  assert.deepEqual(dependencyTree(plan).unlinked_deliverables.map((d) => d.id), ["d1"]);
  assert.deepEqual(dependencyTree(plan, { open: true }).unlinked_deliverables.map((d) => d.id), ["d1"]);
});

test("dates: an impossible day is not a date", () => {
  assert.equal(isDay("2026-02-28"), true);
  assert.equal(isDay("2026-02-30"), false);
  assert.equal(isDay("2026-13-01"), false);
});

test("an older server: --planned says it is not supported; changes and research fail when nothing could be read", async (t) => {
  const data = sampleData();
  data.noCommitment = true;
  data.planChangesDown = ["deliverables", "milestones", "requirements", "workstreams", "project"];
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["tasks", "--planned"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not support --planned or --committed yet/);
  r = await s.run(["changes"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no change history could be read/);
  r = await s.run(["changes", "--json"]);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).errors.length, 5);
});

test("deps numbers requirements as ferris requirement does; a withdrawn one is refused, not shown as empty", async (t) => {
  const data = sampleData();
  data.requirements["p-vertex"].unshift({ id: "r0", title: "Old reporting ask", status: "withdrawn", sort_order: 0 });
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const req = await s.json(["requirement", "--json"]);
  const n = req.requirements.findIndex((x) => x.id === "r1") + 1;
  const d = await s.json(["deps", "--requirement", String(n), "--json"]);
  assert.deepEqual(d.requirements.map((x) => x.id), ["r1"]);
  assert.match((await s.run(["deps", "--requirement", "1"])).stderr, /"Old reporting ask" is withdrawn/);
});

test("ferris changes: a link recorded on both items shows once, and a burst of changes reads as one line", () => {
  const at = "2026-11-13T17:10:05Z";
  const pm = "agent-1";
  const rows = [
    { kind: "deliverables", deliverable_id: "d1", field_name: "milestone", old_value: null, new_value: "m1", actor_id: pm, created_at: at },
    { kind: "milestones", milestone_id: "m1", field_name: "deliverable", old_value: null, new_value: "d1", actor_id: pm, created_at: at },
    // a milestone change with no deliverable side stays
    { kind: "milestones", milestone_id: "m2", field_name: "deliverable", old_value: null, new_value: "d9", actor_id: pm, created_at: at },
    { kind: "requirements", requirement_id: "r1", field_name: "progress_note", old_value: null, new_value: "note", actor_id: pm, created_at: at },
  ];
  const kept = dropMirrors(rows);
  assert.deepEqual(kept.map((c) => `${c.kind}:${c.field_name}`), ["deliverables:milestone", "milestones:deliverable", "requirements:progress_note"]);
  assert.equal(kept[1].milestone_id, "m2");

  const many = Array.from({ length: 12 }, (_, i) => ({ ...rows[0], deliverable_id: `d${i}` }));
  const later = { ...rows[3], created_at: "2026-11-13T17:20:00Z" };
  const groups = groupBursts([later, ...many]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].change, later);
  assert.equal(groups[1].burst.length, 12);
  // fewer than ten together stay as rows
  assert.equal(groupBursts(many.slice(0, 3)).filter((g) => g.change).length, 3);
});

test("upload: sends each file to the project's documents; a name Ferris has is skipped with a reason", async (t) => {
  const { f, s } = await signedInWorkspace(t, sampleData());
  await s.run(["link", "--project", "vertex"]);
  fs.writeFileSync(path.join(s.ws, "kickoff.md"), "# Kickoff\n");
  fs.writeFileSync(path.join(s.ws, "sow.md"), "# SOW\n");
  let r = await s.run(["upload", "kickoff.md", "sow.md"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sent kickoff.md to Vertex Rollout/);
  assert.match(r.stdout, /Next: ferris changes --since 1d/);
  assert.deepEqual(f.st.uploads, [{ name: "kickoff.md", project: "p-vertex" }, { name: "sow.md", project: "p-vertex" }]);
  r = await s.run(["upload", "kickoff.md"]);
  assert.equal(r.status, 1, "nothing was sent");
  assert.match(r.stdout, /kickoff.md not sent: Ferris already has a document with that name. Replace or rename it in the app./);
  assert.doesNotMatch(r.stdout, /✗/, "not shown as a failure");
  fs.writeFileSync(path.join(s.ws, "minutes.md"), "# Minutes\n");
  const j = await s.json(["upload", "minutes.md", "kickoff.md", "--json"]);
  assert.deepEqual(j.sent.map((x) => x.file), ["minutes.md"]);
  assert.deepEqual(j.refused.map((x) => x.file), ["kickoff.md"]);
  assert.match((await s.run(["upload", "nope.md"])).stderr, /nope.md does not exist/);
  assert.equal(f.st.uploads.length, 3);
  // a file Ferris refuses doesn't stop the rest, and the run says it failed
  fs.writeFileSync(path.join(s.ws, "broken.md"), "# Broken\n");
  fs.writeFileSync(path.join(s.ws, "notes.md"), "# Notes\n");
  const k = await s.run(["upload", "broken.md", "notes.md", "--json"]);
  assert.equal(k.status, 1);
  const out = JSON.parse(k.stdout);
  assert.deepEqual(out.sent.map((x) => x.file), ["notes.md"]);
  assert.match(out.refused[0].reason, /could not read it/);
  // a sign-in or access error stops the run, and says what wasn't sent
  fs.writeFileSync(path.join(s.ws, "locked.md"), "# Locked\n");
  fs.writeFileSync(path.join(s.ws, "after.md"), "# After\n");
  const stop = await s.run(["upload", "notes.md", "locked.md", "after.md", "--json"]);
  assert.equal(stop.status, 1);
  const so = JSON.parse(stop.stdout);
  assert.deepEqual(so.stopped.not_sent, ["locked.md", "after.md"]);
  assert.ok(!f.st.uploads.some((x) => x.name === "after.md"));
  fs.writeFileSync(path.join(s.ws, "big.bin"), Buffer.alloc(20 * 1024 * 1024 + 1));
  assert.match((await s.run(["upload", "big.bin"])).stderr, /larger than 20 MB/);
});

test("task --client: the contact is the one Responsible and the task waits for review; --requests shows the rounds", async (t) => {
  const data = sampleData();
  data.actors["p-vertex"].push({ actor_id: "a-priya", display_name: "Priya Client", actor_type: "contact" });
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["task", "new", "Send the tax samples", "--client", "priya"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /send it with --send, or a person on the team sends it from the task in the app/);
  assert.deepEqual(f.st.created.at(-1), { title: "Send the tax samples", assignees: [{ actor_id: "a-priya", raci_role: "responsible" }], portal_task_state: "needs_review" });
  assert.match((await s.run(["task", "new", "X", "--client", "sam"])).stderr, /no client contact in Vertex Rollout matches "sam"/);
  assert.match((await s.run(["task", "new", "X", "--client", "priya", "--owner", "sam"])).stderr, /--owner or --client/);

  await s.run(["task", "T-2"]);
  r = await s.run(["task", "T-2", "--client", "Priya Client"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-2 now the client's, waiting for review/);
  assert.deepEqual(f.st.patches.at(-1), { task_id: "t2", assignees: [{ actor_id: "a-priya", raci_role: "responsible" }, { actor_id: "a-sam" }], portal_task_state: "needs_review" });

  // once the client has it, --client can't pull it back
  data.requests = {
    t2: {
      current_round: 1,
      rounds: [{ round: 1, ask: "Send the signed memo.", questions: [{ key: "q1", label: "Which entity signs?" }], sent_at: "2026-11-18T10:00:00Z", responses: [{ answers: { q1: "Acme UK" }, decision: null, note: "Attached tomorrow", actor_id: "a-priya", created_at: "2026-11-19T09:00:00Z" }] }],
    },
  };
  data.tasks["p-vertex"].find((x) => x.id === "t2").portal_task_state = "sent";
  assert.match((await s.run(["task", "T-2", "--client", "priya"])).stderr, /already with the client/);

  r = await s.run(["task", "T-2", "--requests"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Round 1 · sent Nov 18 · answered/);
  assert.match(r.stdout, /Send the signed memo\./);
  assert.match(r.stdout, /1\. Which entity signs\?/);
  assert.match(r.stdout, /Priya Client answered Nov 19/);
  assert.match(r.stdout, /1\. Which entity signs\?\n\s+Acme UK/);
  assert.match(r.stdout, /Note: Attached tomorrow/);
  r = await s.run(["task", "T-1", "--requests"]);
  assert.match(r.stdout, /T-1 asks the client nothing yet/);
  const j = await s.json(["task", "T-2", "--requests", "--json"]);
  assert.equal(j.rounds[0].ask, "Send the signed memo.");
  assert.match((await s.run(["task", "T-2", "--requests", "--history"])).stderr, /each go on their own/);
});

test("parseQuestion: text, a typed question, a choice; bad choices refused", () => {
  assert.deepEqual(parseQuestion("What is the PO number?"), { label: "What is the PO number?", type: "text", required: true });
  assert.deepEqual(parseQuestion("file: Your hourly invoice sample"), { label: "Your hourly invoice sample", type: "file", required: true });
  assert.deepEqual(parseQuestion("Which window works? | Fri 10:00 | Mon 14:00"), { label: "Which window works?", type: "select", required: true, options: ["Fri 10:00", "Mon 14:00"] });
  assert.equal(parseQuestion("multiselect: Which modules? | Billing | Time").type, "multiselect");
  assert.equal(parseQuestion("Note: keep this").label, "Note: keep this", "a prefix that is not a type stays in the label");
  assert.throws(() => parseQuestion("Pick one | only"), /at least two options/);
  assert.throws(() => parseQuestion("select: Pick one"), /needs options/);
  assert.throws(() => parseQuestion("date: When? | a | b"), /options go with select or multiselect/);
});

test("task --ask/--question: writes a client task's request; refused on a task that isn't the client's", async (t) => {
  const data = sampleData();
  data.actors["p-vertex"].push({ actor_id: "a-priya", display_name: "Priya Client", actor_type: "contact" });
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["task", "new", "Choose the part-two time", "--client", "priya", "--ask", "Priya, please pick a time.", "--question", "Which window works? | Fri 10:00 | Mon 14:00"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Created T-\d+ Choose the part-two time · asks the ask and 1 question/);
  assert.deepEqual(f.st.requestWrites.at(-1).questions, [{ label: "Which window works?", type: "select", required: true, options: ["Fri 10:00", "Mon 14:00"] }]);
  assert.match((await s.run(["task", "new", "X", "--ask", "hi"])).stderr, /--ask and --question go with --client/);

  // an existing task: read first; the server refuses one that isn't the client's
  assert.match((await s.run(["task", "T-2", "--ask", "Send it"])).stderr, /read T-2 first/);
  await s.run(["task", "T-2"]);
  r = await s.run(["task", "T-2", "--ask", "Send it"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Only a client's task carries a request/);
  r = await s.run(["task", "T-2", "--client", "priya", "--ask", "Send the memo.", "--question", "file: The signed memo"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-2 now the client's, waiting for review, asks the ask and 1 question/);
  assert.deepEqual(f.st.requestWrites.at(-1), { task_id: "t2", ask: "Send the memo.", questions: [{ label: "The signed memo", type: "file", required: true }] });
  const qfile = path.join(s.ws, "q.json");
  fs.writeFileSync(qfile, JSON.stringify([{ label: "PO number", type: "text" }]));
  const j = await s.json(["task", "T-2", "--questions", "@q.json", "--json"]);
  assert.deepEqual(j.request.questions, [{ label: "PO number", type: "text" }]);
  await s.run(["task", "T-2", "--questions", "none"]);
  assert.deepEqual(f.st.requestWrites.at(-1), { task_id: "t2", questions: [] });
  assert.match((await s.run(["task", "T-2", "--questions", "{"])).stderr, /--questions takes a JSON list/);
  assert.match((await s.run(["task", "T-2", "--ask", "x", "--history"])).stderr, /each go on their own/);
});

test("task --send and follow-ups: ask first, --yes to go ahead; a sent task's --ask is a follow-up", async (t) => {
  const data = sampleData();
  data.actors["p-vertex"].push({ actor_id: "a-priya", display_name: "Priya Client", actor_type: "contact" });
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  // off a terminal, anything that reaches the client needs --yes
  let r = await s.run(["task", "new", "Send the samples", "--client", "priya", "--ask", "Please send them.", "--send"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /this reaches the client, so add --yes/);
  r = await s.run(["task", "new", "Send the samples", "--client", "priya", "--ask", "Please send them.", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sent T-\d+ to Priya Client/);
  assert.equal(f.st.sends.length, 1);
  assert.match((await s.run(["task", "new", "X", "--send", "--yes"])).stderr, /--send goes with --client/);

  await s.run(["task", "T-2"]);
  await s.run(["task", "T-2", "--client", "priya"]);
  assert.match((await s.run(["task", "T-2", "--send", "--yes"])).stderr, /asks the client nothing yet: add --ask or --question/);
  const writes = f.st.requestWrites?.length ?? 0;
  assert.match((await s.run(["task", "T-2", "--ask", "", "--send", "--yes"])).stderr, /add --ask or --question/);
  assert.equal(f.st.requestWrites?.length ?? 0, writes, "refused before the write");
  // closed, or about to be, or only planned: not sent
  assert.match((await s.run(["task", "T-2", "--ask", "Memo?", "--status", "cancelled", "--reason", "x", "--send", "--yes"])).stderr, /T-2 is cancelled: reopen it/);
  data.tasks["p-vertex"].find((x) => x.id === "t2").commitment = "planned";
  assert.match((await s.run(["task", "T-2", "--ask", "Memo?", "--send", "--yes"])).stderr, /planned, not agreed yet/);
  data.tasks["p-vertex"].find((x) => x.id === "t2").commitment = "committed";
  await s.run(["task", "T-2", "--ask", "Send the 2024 memo."]);
  assert.match((await s.run(["task", "T-2", "--send"])).stderr, /add --yes/);
  r = await s.run(["task", "T-2", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sent T-2 to Priya Client/);
  assert.deepEqual(f.st.sends.at(-1), "t2");
  assert.match((await s.run(["task", "T-2", "--send", "--yes"])).stderr, /already with the client/);
  assert.match((await s.run(["task", "T-2", "--ask", "More?", "--send", "--yes"])).stderr, /drop --send/);
  // a follow-up waits for the client's answer
  assert.match((await s.run(["task", "T-2", "--ask", "And the 2025 one?", "--yes"])).stderr, /haven't answered yet/);

  // once they answer, --ask asks a follow-up, which goes out
  data.requests.t2.rounds[0].responses = [{ answers: {}, actor_id: "a-priya", created_at: "2026-12-02T09:00:00Z" }];
  assert.match((await s.run(["task", "T-2", "--ask", "And the 2025 one?"])).stderr, /add --yes/);
  r = await s.run(["task", "T-2", "--ask", "And the 2025 one?", "--question", "file: The 2025 memo", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /T-2 asks a follow-up \(round 2\): the ask and 1 question/);
  assert.match(r.stdout, /Sent to Priya Client/);
  // round 2 answered: --json says the next follow-up went; an empty ask or a close in the same command is refused first
  data.requests.t2.rounds.at(-1).responses = [{ answers: {}, actor_id: "a-priya", created_at: "2026-12-03T09:00:00Z" }];
  const before = f.st.requestWrites.length;
  assert.match((await s.run(["task", "T-2", "--ask", "", "--yes"])).stderr, /a follow-up needs an ask/);
  assert.match((await s.run(["task", "T-2", "--status", "cancelled", "--reason", "x", "--ask", "More?", "--yes"])).stderr, /T-2 is cancelled: reopen it to ask the client more/);
  assert.equal(f.st.requestWrites.length, before, "refused before the write");
  assert.equal((await s.json(["task", "T-2", "--ask", "And 2023?", "--yes", "--json"])).sent, true);

  // taken back in the app: its rounds keep their sent dates, and it can go again
  data.tasks["p-vertex"].find((x) => x.id === "t2").portal_task_state = "ready_to_send";
  assert.match((await s.run(["task", "T-2", "--title", "Memo", "--ask", "Again?", "--yes"])).stderr, /already gone to the client once/);
  assert.notEqual(f.st.patches.at(-1)?.title, "Memo", "refused before the edit");
  r = await s.run(["task", "T-2", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sent T-2 to Priya Client/);
  // given to the client and sent in one command
  data.tasks["p-vertex"].find((x) => x.id === "t3").commitment = "committed";
  await s.run(["task", "T-3"]);
  r = await s.run(["task", "T-3", "--client", "priya", "--ask", "The Q3 report?", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.st.patches.at(-1).portal_task_state, "needs_review");
  assert.equal(f.st.sends.at(-1), "t3");
  // a task that isn't the client's isn't sent
  assert.match((await s.run(["task", "T-1", "--send", "--yes"])).stderr, /isn't waiting to go to the client: give it to a contact with --client first/);
});

test("task --unsend: takes a sent task back off the client's portal, asks first, and it can go again", async (t) => {
  const data = sampleData();
  data.actors["p-vertex"].push({ actor_id: "a-priya", display_name: "Priya Client", actor_type: "contact" });
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  await s.run(["task", "T-2"]);
  await s.run(["task", "T-2", "--client", "priya", "--ask", "Send the 2024 memo.", "--send", "--yes"]);
  assert.equal(f.st.sends.at(-1), "t2");
  assert.match((await s.run(["task", "T-2", "--send", "--yes"])).stderr, /to take it back: ferris task T-2 --unsend/);

  let r = await s.run(["task", "T-2", "--unsend"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Take T-2 back from Priya Client.*this changes what the client sees, so add --yes/);
  assert.match((await s.run(["task", "T-2", "--unsend", "--send", "--yes"])).stderr, /--send or --unsend, not both/);
  assert.match((await s.run(["task", "T-2", "--unsend", "--title", "X", "--yes"])).stderr, /each go on their own/);
  assert.equal(f.st.unsends, undefined, "refused before the write");
  // a task not read yet isn't taken back, and task new takes no --unsend
  data.tasks["p-vertex"].find((x) => x.id === "t3").portal_task_state = "sent";
  assert.match((await s.run(["task", "T-3", "--unsend", "--yes"])).stderr, /read T-3 first/);
  assert.match((await s.run(["task", "new", "X", "--client", "priya", "--ask", "Q?", "--send", "--unsend", "--yes"])).stderr, /--unsend goes on a task that was sent/);
  assert.equal(f.st.sends.length, 1, "task new with --unsend sends nothing");
  r = await s.run(["task", "T-2", "--unsend", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Took T-2 back from Priya Client: it is off their portal/);
  assert.match(r.stdout, /ferris task T-2 --send/);
  assert.deepEqual(f.st.unsends, ["t2"]);
  assert.match((await s.run(["task", "T-2", "--unsend", "--yes"])).stderr, /isn't on the client's portal, so there is nothing to take back/);
  assert.match((await s.run(["task", "T-2", "--requests"])).stdout, /Round 1 · sent .* · taken back/);
  assert.equal(f.st.unsends.length, 1);

  // it goes again, and --json says what happened
  r = await s.run(["task", "T-2", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  const j = await s.json(["task", "T-2", "--unsend", "--yes", "--json"]);
  assert.equal(j.unsent, true);
  assert.equal(j.unsend.portal_task_state, "ready_to_send");
  assert.ok(j.next.some((x) => x.command.includes("--send")), "an unanswered round can go again");

  // an answered round isn't offered for a send again: it would ask what the client already told us
  r = await s.run(["task", "T-2", "--send", "--yes"]);
  assert.equal(r.status, 0, r.stderr);
  data.requests.t2.rounds[0].responses = [{ answers: {}, actor_id: "a-priya", created_at: "2026-12-02T09:00:00Z" }];
  r = await s.run(["task", "T-2", "--unsend", "--yes"]);
  assert.match(r.stdout, /they had already answered it/);
  assert.doesNotMatch(r.stdout, /--send/);
  assert.doesNotMatch((await s.run(["task", "T-2", "--requests"])).stdout, /--send/);
});

test("task --requests: answers in question order, choices joined, files by name, gaps marked", async (t) => {
  const data = sampleData();
  data.actors["p-vertex"].push({ actor_id: "a-priya", display_name: "Priya Client", actor_type: "contact" });
  data.tasks["p-vertex"].find((x) => x.id === "t2").portal_task_state = "sent";
  data.requests = {
    t2: {
      current_round: 2,
      rounds: [
        {
          round: 1,
          ask: "Which channels go in?",
          questions: [
            { key: "include", label: "Channels to include", type: "multiselect", options: ["#eng", "#ops", "#social"] },
            { key: "sample", label: "A sample export", type: "file" },
            { key: "count", label: "How many workspaces?", type: "number" },
            { key: "notes", label: "Anything else?", type: "textarea" },
          ],
          sent_at: "2026-11-05T10:00:00Z",
          responses: [{ answers: { include: ["#eng", "#ops"], sample: "export.zip", count: 2, extra: "kept" }, actor_id: "a-priya", created_at: "2026-11-06T09:00:00Z" }],
        },
        { round: 2, ask: "And the archived ones?", questions: [{ key: "archived", label: "Archived channels to keep" }], sent_at: "2026-11-07T10:00:00Z", responses: [] },
      ],
    },
  };
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const r = await s.run(["task", "T-2", "--requests"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1\. Channels to include\n\s+#eng, #ops/);
  assert.match(r.stdout, /2\. A sample export\n\s+export\.zip \(file\)/);
  assert.match(r.stdout, /3\. How many workspaces\?\n\s+2\n/);
  assert.match(r.stdout, /4\. Anything else\?\n\s+no answer/);
  assert.match(r.stdout, /extra: kept/);
  assert.match(r.stdout, /Round 2 · sent Nov 7 · waiting on the client/);
  assert.match(r.stdout, /1\. Archived channels to keep/);
  assert.match(r.stdout, /ferris download T-2/);
  assert.doesNotMatch(r.stdout, /--ask/, "no follow-up while the current round waits on the client");
  assert.equal(answerText(true), "yes");
  assert.equal(answerText([]), null);
  assert.equal(answerText({ filename: "a.pdf", attachment_id: "x" }), "a.pdf");
});

test("format: wrap, markdown, mentions, knowledge records and timestamps on their local day", async () => {
  const f = await import("../src/ferris/format.js");
  assert.equal(f.days(1), "1 day");
  assert.equal(f.days(3), "3 days");
  assert.equal(f.plainMarkdown("## Plan\n**Due** `Nov 3`, see [the SOW](https://x.test/s)", (s) => `<${s}>`), "Plan\n<Due> Nov 3, see the SOW");
  assert.equal(f.withNames("@[a1] and @[zz] look", new Map([["a1", "Priya"]])), "@Priya and @someone look");
  const k = f.knowledgeParts({ title: "Document: 01_Session.md | Source: general | Type: DocumentType.KNOWLEDGE", text: "Priya will send two samples. | When: 2026-11-19 17:00 PST | Involving: Priya Shah | The first ones were generic." });
  assert.deepEqual(k, { fact: "Priya will send two samples.", when: "2026-11-19 17:00 PST", who: "Priya Shah", note: "The first ones were generic.", file: "01_Session.md" });
  assert.equal(f.knowledgeParts({ title: "Kickoff notes", text: "Marco owns it." }).file, "Kickoff notes");
  // a table isn't a fact record: it shows whole, and a metadata title isn't taken for a file
  assert.deepEqual(f.knowledgeParts({ title: "Source: slack | Type: message", text: "| Owner | Due |\n| Priya | Dec 3 |" }), { fact: "| Owner | Due |\n| Priya | Dec 3 |", when: null, who: null, note: null, file: null });
  // off a terminal (here) wrap only indents; the line stays whole for an agent
  assert.equal(f.wrap("one\n\ntwo", 2), "  one\n\n  two");
  const evening = new Date(2026, 10, 18, 22, 30); // 22:30 local on Nov 18
  assert.equal(f.fmtDate(evening.toISOString()), f.fmtDate("2026-11-18"));
});

test("brief: time to spare before the target is not shown as days late", async (t) => {
  const data = sampleData();
  data.brief = { for_date: "2026-11-12", moves: [], projects: [{ project_id: "p-vertex", name: "Vertex Rollout", health: "on_track", next: "Next: the billing session", summary: { days_late: -46, target_date: "2027-01-29" } }] };
  const { s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const r = await s.run(["brief", "--no-prep"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Vertex Rollout {2}on track · target Jan 29 {2}Nov 12/);
  assert.match(r.stdout, /Up next: the billing session/);
  assert.doesNotMatch(r.stdout, /late|Next: Next/);
});

test("link --project: two projects with the same name are listed, not guessed; the short id picks one", async (t) => {
  const data = sampleData();
  data.projects.push({ id: "9f3c2a1b-7d4e-4c2a-9b1e-5a6f7c8d9e0f", name: "Vertex Rollout", organization_id: "org-1" });
  const { s } = await signedInWorkspace(t, data);
  let r = await s.run(["link", "--project", "Vertex Rollout"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"Vertex Rollout" matches 2: Vertex Rollout \(p-vertex\), Vertex Rollout \(9f3c2a1b\). Pass more of the name, or the id/);
  r = await s.run(["link", "--project", "9f3c2a1b"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.ws, ".ferris", "link.json"), "utf8")).project_id, "9f3c2a1b-7d4e-4c2a-9b1e-5a6f7c8d9e0f");
});

test("draftReview: who approved a draft, and whether it was saved again since", () => {
  const names = new Map([["a-sam", "Sam"]]);
  const draft = (extra) => ({ type: "draft_artifact", ...extra });
  const approved = (version, by = "a-sam") => ({ version, by_actor_id: by, at: "2026-11-06T09:00:00Z" });
  assert.equal(draftReview(draft({ version: 2, approval: approved(2) }), names), " · approved by Sam");
  assert.equal(draftReview(draft({ version: 3, approval: approved(2) }), names), " · v3 saved after v2 was approved by Sam");
  assert.equal(draftReview(draft({ version: 2, approval: approved(2, "a-gone") }), names), " · approved");
  // no approval: never approved, or the task was closed with Approve and close, which records none
  assert.equal(draftReview(draft({ version: 2, approval: null }), names), "");
  // an older server sends neither field
  assert.equal(draftReview(draft({}), names), "");
  assert.equal(draftReview({ type: "input_file", version: 1, approval: approved(1) }, names), "");
});

test("api --tools: the MCP tools by name with their first sentence, one tool's inputs, an unknown name refused", async (t) => {
  const { s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  let r = await s.run(["api", "--tools"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /list_issues\s+The project's open issues\.\nlist_my_recent_updates\s+What changed for you\.\n/);
  r = await s.run(["api", "--tools", "list_my_recent_updates"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /What changed for you\. Newest first\.[\s\S]*Inputs \(--args JSON\):[\s\S]*"days"/);
  const j = await s.json(["api", "--tools", "--json"]);
  assert.deepEqual(j.tools.map((x) => x.name), ["list_issues", "list_my_recent_updates"], "sorted, like the text list");
  const one = await s.json(["api", "--tools", "list_my_recent_updates", "--json"]);
  assert.equal(one.tool.inputSchema.properties.days.type, "integer");
  r = await s.run(["api", "--tools", "list_issues"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Inputs \(--args JSON\):\n\{\}/, "a tool with no inputSchema shows empty inputs");
  r = await s.run(["api", "--tools", "nope"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no tool named nope/);
});

test("session start refreshes skill copies ferris installed from an older version, and nothing else", async (t) => {
  const { s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  assert.equal((await s.run(["install", "skill", "ferris"])).status, 0);
  assert.equal((await s.run(["install", "skill", "--agent", "claude"])).status, 0);
  const version = JSON.parse(fs.readFileSync(path.join(path.dirname(BIN), "..", "package.json"), "utf8")).version;
  const skills = path.join(s.env.CLAUDE_CONFIG_DIR, "skills");
  const marker = (dir) => JSON.parse(fs.readFileSync(path.join(skills, dir, ".ferris.json"), "utf8"));
  const age = (dir, v) => fs.writeFileSync(path.join(skills, dir, ".ferris.json"), JSON.stringify({ ...marker(dir), version: v }));
  // an older ferris copy with stale text, a newer project-state copy, and a folder ferris didn't make
  age("ferris", "0.0.1");
  fs.writeFileSync(path.join(skills, "ferris", "SKILL.md"), "old text");
  age("project-state", "99.0.0");
  fs.mkdirSync(path.join(skills, "theirs"), { recursive: true });
  fs.writeFileSync(path.join(skills, "theirs", "SKILL.md"), "mine");

  const r = await s.run(["check"], { input: JSON.stringify({ session_id: "s1", source: "startup", cwd: s.ws }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, new RegExp(`skills were updated to v${version.replace(/\./g, "\\.")} \\(from v0\\.0\\.1\\)`));
  assert.equal(marker("ferris").version, version);
  assert.match(fs.readFileSync(path.join(skills, "ferris", "SKILL.md"), "utf8"), /^---\nname: ferris/);
  assert.equal(marker("project-state").version, "99.0.0", "never refreshed to an older version");
  assert.equal(fs.readFileSync(path.join(skills, "theirs", "SKILL.md"), "utf8"), "mine");

  // up to date: nothing to say
  const again = await s.run(["check"], { input: JSON.stringify({ session_id: "s2", source: "startup", cwd: s.ws }) });
  assert.doesNotMatch(again.stdout, /skills were updated/);

  // project-state, user-level and in this workspace's project: refreshed with the install's text rewrites
  assert.equal((await s.run(["install", "skill", "--agent", "claude", "--dir", s.ws])).status, 0);
  const projectSkills = path.join(s.ws, ".claude", "skills");
  for (const base of [skills, projectSkills]) {
    const dir = path.join(base, "project-state");
    fs.writeFileSync(path.join(dir, ".ferris.json"), JSON.stringify({ package: "@ferris-ai/cli", version: "0.0.1" }));
    fs.appendFileSync(path.join(dir, "SKILL.md"), "\nRun python3 SKILL_DIR/scripts/engine.py status\n");
  }
  // four sessions start at once: each folder ends complete and current, with no leftovers beside it
  await Promise.all(["a", "b", "c", "d"].map((id) => s.run(["check"], { input: JSON.stringify({ session_id: id, source: "startup", cwd: s.ws }) })));
  for (const base of [skills, projectSkills]) {
    const dir = path.join(base, "project-state");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".ferris.json"), "utf8")).version, version);
    const text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
    assert.doesNotMatch(text, /python3 SKILL_DIR\/scripts\/engine\.py/);
    assert.ok(fs.existsSync(path.join(dir, "scripts", "engine.py")), "the whole skill, not a partial copy");
    assert.deepEqual(fs.readdirSync(base).filter((n) => /\.(new|old)-/.test(n)), []);
    assert.deepEqual(fs.existsSync(path.join(base, ".ferris-staging")) ? fs.readdirSync(path.join(base, ".ferris-staging")) : [], []);
  }

  // a refresh killed between its two renames: the skill folder is missing and its copy sits in staging; a half-built
  // copy from another cut-off run is old. The next session start puts the skill back and clears both.
  const stage = path.join(skills, ".ferris-staging");
  fs.mkdirSync(stage, { recursive: true });
  fs.renameSync(path.join(skills, "ferris"), path.join(stage, "old-ferris-1-abc"));
  fs.cpSync(path.join(skills, "project-state"), path.join(stage, "new-project-state-2-def"), { recursive: true });
  const past = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(path.join(stage, "new-project-state-2-def"), past, past);
  await s.run(["check"], { input: JSON.stringify({ session_id: "e", source: "startup", cwd: s.ws }) });
  assert.equal(marker("ferris").version, version, "the missing skill is back");
  assert.deepEqual(fs.readdirSync(stage), []);
});
