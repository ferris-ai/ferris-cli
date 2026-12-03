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
  assert.ok(f.st.calls.includes("POST /ferris/mcp"), "updates come through the MCP endpoint");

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
});

test("brief: says so when the server lacks it; a project workspace gets its project's part, --all the whole day", async (t) => {
  const data = sampleData();
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const none = await s.run(["brief"]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /does not offer the daily brief to the CLI yet/);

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
  assert.match(r.stdout, /Next: Get the test plan approved/);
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
  assert.equal((await prompt()).stdout, "", "nothing to say while it is still being written");

  data.briefPrepSteps = 0; // finished: the background follower sees it on its next read
  const until = Date.now() + 10000;
  while (!scope().ready_at && Date.now() < until) await new Promise((res) => setTimeout(res, 50));
  assert.ok(scope().ready_at, "the background follower recorded the finished brief");

  const told = await prompt();
  const ctx = JSON.parse(told.stdout).hookSpecificOutput;
  assert.equal(ctx.hookEventName, "UserPromptSubmit");
  assert.match(ctx.additionalContext, /^\[ferris\] Today's brief, which was still being written when you showed it, is finished\./);
  assert.match(ctx.additionalContext, /run `ferris brief --no-prep`/);
  assert.equal((await prompt()).stdout, "", "said once");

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
  assert.match(none.stderr, /does not offer Flow to the CLI yet/);

  data.flow = {
    "p-vertex": [
      {
        task_id: "t1", task_number: 406, title: "Managed-app environments", situation: "approve",
        brief: { headline: "Approve: Managed-app environments", why_it_matters: "T-202 waits on it" },
        buttons: [{ key: "approve", label: "Approve" }, { key: "request_changes", label: "Ask for changes", input_label: "What should change?" }],
        impact: { unblocks_count: 1 },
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

  // run by an agent (no terminal): every card, its buttons, how to answer
  const list = await s.run(["flow"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /Flow · Vertex Rollout/);
  assert.match(list.stdout, /T-406 {2}Jacob's environments are ready for you/);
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
  assert.match(r.stdout, /in progress · high · due 2026-11-20/);
  assert.match(r.stdout, /Map each product to its Vertex tax code\./);
  assert.match(r.stdout, /What the project knows/);
  assert.match(r.stdout, /Marco owns the tax codes.*\(Kickoff notes\)/);
  assert.match(f.st.searches[0].query, /^Map the tax codes\. Map each product/);

  r = await s.run(["comment", "T-1", "Mapping", "the", "first", "family", "--mention", "sam"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Commented on T-1 · 1 mentioned/);
  assert.deepEqual(f.st.comments.at(-1), { id: "c1", task_id: "t1", body: "@[a-sam] Mapping the first family", mention_actor_ids: ["a-sam"] });

  r = await s.run(["task", "T-1", "--status", "completed"]);
  assert.match(r.stderr, /completing a task needs --resolution/);
  r = await s.run(["task", "T-1", "--status", "cancelled"]);
  assert.match(r.stderr, /cancelling is not done here: use Flow's "Not needed" button/);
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
  assert.ok(f.st.searches.every((x) => x.via === "mcp"), "an older server answers through the MCP tool");
  data.newRoutes = true; // a server with GET /projects/{id}/context
  const viaRest = await s.json(["search", "tax codes", "--json"]);
  assert.equal(viaRest.results[0].title, "Kickoff notes");
  assert.equal(f.st.searches.at(-1).via, "rest");
  assert.equal((await s.run(["task", "9"])).status, 1);
});

test("decide: one question at most, in rank order, never the same one twice a day", () => {
  const link = { organization_id: "org-1", organization_name: "Acme", project_id: "p-vertex", project_name: "Vertex Rollout" };
  const ferris = {
    updates: sampleData().updates,
    disagreements: [{ deliverable: "D-1", title: "Taxability matrix", local: "not_started", as_of: "2026-05-10", epic_title: "Taxability matrix", ferris: "completed" }],
    brief: { supported: true, opened_today: false },
    next: [{ task_number: 1, title: "Map the tax codes", reason: "unblocks 3 tasks" }],
  };
  const local = { due: [{ ws: "/w/vertex", line: "[project-state] Vertex: 2 new files. Ask the user whether to update it now.", fact: "[project-state] Vertex: 2 new files." }] };
  const d1 = decide({ local, ferris, link, signed: true });
  assert.equal(d1.question.rank, 1);
  assert.match(d1.question.ask, /One thing in Ferris is waiting on the user: a client is waiting on T-3 "Confirm go-live date"/);
  assert.ok(d1.facts.some((x) => /Local state and Ferris differ on D-1/.test(x)));
  assert.ok(d1.facts.some((x) => /Vertex: 2 new files\.$/.test(x)), "lower ranks become plain facts");
  assert.ok(d1.facts.some((x) => /next steps in Vertex Rollout: T-1 Map the tax codes/.test(x)));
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

test("proposeMap pairs deliverables and epics one to one by title", () => {
  const pairs = proposeMap(
    [{ id: "D-1", title: "Taxability Matrix" }, { id: "D-2", title: "Integration design document" }, { id: "D-3", title: "Training" }],
    [{ id: "e1", title: "Taxability matrix" }, { id: "e2", title: "Integration design" }, { id: "e3", title: "Data migration" }],
  );
  assert.deepEqual(pairs.map((p) => [p.deliverable, p.epic_id]), [["D-1", "e1"], ["D-2", "e2"]]);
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

  // match deliverables to epics: D-1 is not started locally but completed in Ferris
  const map = await s.json(["link", "map", "vertex", "--json", "--yes"]);
  assert.deepEqual(map.pairs.map((p) => [p.deliverable, p.epic_id]), [["D-1", "e1"], ["D-2", "e2"]]);

  // the async part (Claude Code): fetch, cache, and bring up what waits on the user
  const hook = (sid, source = "startup") => JSON.stringify({ session_id: sid, source, cwd: s.ws });
  let r = await s.run(["check", "--remote"], { input: hook("s1") });
  assert.equal(r.status, 0, r.stderr);
  let ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^\[ferris\] One thing in Ferris is waiting on the user: a client is waiting on T-3 "Confirm go-live date"/);
  const cached = s.cache("ferris");
  assert.equal(cached.disagreements[0].deliverable, "D-1");
  assert.equal(cached.next[0].title, "Map the tax codes");
  assert.equal(cached.brief.supported, false);

  // the next session start reads the cache: the client question was raised today, so the disagreement is next;
  // the new local documents become a fact, and the source folder is watched
  r = await s.run(["check"], { input: hook("s2") });
  let out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.match(out.additionalContext, /^\[ferris\] Local project state and Ferris disagree on D-1 "Taxability matrix": local says not_started/);
  assert.match(out.additionalContext, /For reference.*linked to Ferris: Vertex Rollout.*2 new files.*next steps in Vertex Rollout/s);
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

test("sync: lists first, asks, uploads only new and changed files, and the check offers it when behind", async (t) => {
  const { f, s } = await signedInWorkspace(t);
  await s.run(["link", "--project", "vertex"]);
  const { inbox } = makeLocalProject(s, "vertex", []);
  assert.equal((await s.run(["watch", "mark", "vertex", "--force", "*"])).status, 0); // records the source files, as an update does (no units in this test)

  const dry = await s.run(["sync", "vertex", "--dry-run"]);
  assert.match(dry.stdout, /2 documents .* from vertex would go to Vertex Rollout/);
  assert.equal(f.st.uploads.length, 0);
  const noYes = await s.run(["sync", "vertex"]);
  assert.equal(noYes.status, 1, "off a terminal it needs --yes");
  assert.match(noYes.stderr, /first sync: confirm with --yes/);
  const up = await s.run(["sync", "vertex", "--yes"]);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual(f.st.uploads.map((u) => [u.name, u.project]).sort(), [["kickoff.md", "p-vertex"], ["sow.md", "p-vertex"]]);
  assert.match((await s.run(["sync", "vertex", "--yes"])).stdout, /Ferris has every document/);

  fs.writeFileSync(path.join(inbox, "minutes.md"), "Weekly sync\n");
  await s.run(["watch", "mark", "vertex", "--force", "*"]);
  const r = await s.run(["check"], { input: JSON.stringify({ session_id: "z", source: "startup" }) });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /^\[ferris\] Local project vertex has updates Ferris does not have yet/);
  await s.run(["sync", "vertex", "--yes"]);
  assert.deepEqual(f.st.uploads.map((u) => u.name).slice(-1), ["minutes.md"], "only the new file");

  // a changed file keeps its name, which Ferris already has: reported, not sent again, and not offered as unsynced
  fs.appendFileSync(path.join(inbox, "minutes.md"), "Second item\n");
  await s.run(["watch", "mark", "vertex", "--force", "*"]);
  const again = await s.run(["sync", "vertex", "--yes"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout + again.stderr, /1 file not sent: Ferris already has a document with that name/);
  assert.equal(f.st.uploads.length, 3);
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
  assert.match((await s.run(["doctor"])).stdout, /reminders on \(this workspace\)|skill not installed/);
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
  assert.match(ctx(await msg("hi")), /\[ferris\] 2 documents in local project vertex are not in Ferris \(Vertex Rollout\) yet.*offer `ferris sync vertex`/);
  assert.doesNotMatch(ctx(await msg("hi again")), /not in Ferris/);

  // outside a linked workspace, nothing
  const out = await s.run(["check", "--prompt"], { cwd: s.root, input: JSON.stringify({ cwd: s.root, prompt: "T-1" }) });
  assert.equal(out.stdout, "");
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

test("newer servers: the actor marked is_you, and REST for updates and next actions (no MCP needed)", async (t) => {
  const data = { ...sampleData(), newRoutes: true };
  // names no longer match: only is_you can say which actor is the user
  data.members = { "p-vertex": [{ user_id: "user-1", name: "Someone Else" }], "p-other": [] };
  const { f, s } = await signedInWorkspace(t, data);
  await s.run(["link", "--project", "vertex"]);
  const mine = await s.json(["tasks", "--mine", "--json"]);
  assert.deepEqual(mine.tasks.map((x) => x.task_number).sort(), [1, 2, 3]);
  const ups = await s.json(["updates", "--json"]);
  assert.deepEqual(ups.updates.map((u) => u.task_id), ["t3"]);
  const r = await s.run(["check", "--remote"], { input: JSON.stringify({ session_id: "n1", source: "startup", cwd: s.ws }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.cache("ferris").next[0].title, "Map the tax codes");
  assert.ok(f.st.calls.includes("GET /ferris/v1/me/recent-updates"));
  assert.ok(f.st.calls.includes("GET /ferris/v1/projects/p-vertex/next-actions"));
  assert.ok(!f.st.calls.includes("POST /ferris/mcp"), "no MCP session needed on a newer server");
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
  data.epics["p-other"] = [{ id: "h1", title: "Board pack", status: "completed" }];
  const { f, s } = await signedInWorkspace(t, data);
  makeLocalProject(s, "harbor", [["D-1", "Board pack", "in_progress"]]);
  // no workspace link yet: linking the local project also links the workspace to the org
  const r = await s.run(["link", "--local", "harbor", "--project", "harbor"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Linked local project harbor to Harbor Reporting/);
  assert.match(r.stdout, /Linked this workspace to Acme Delivery \(whole organization\)/);
  const map = await s.json(["link", "map", "harbor", "--json", "--yes"]);
  assert.equal(map.ferris_project, "Harbor Reporting");
  assert.deepEqual(map.pairs.map((p) => p.epic_id), ["h1"]);
  await s.run(["watch", "mark", "harbor", "--force", "*"]);
  const up = await s.run(["sync", "harbor", "--yes"]);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual([...new Set(f.st.uploads.map((u) => u.project))], ["p-other"]);
  const st = await s.run(["status"]);
  assert.match(st.stdout, /Local project harbor → Harbor Reporting \(its own link\)/);
  // the check compares it with its own project's epics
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
  assert.match(r.stdout, /2\s+tax-codes\.xlsx\s+draft · Tax code map/);
  assert.match(r.stdout, /ferris download T-1 <number>/);
  const task = await s.json(["task", "T-1", "--json"]);
  assert.equal(task.attachments.length, 3);
  assert.match((await s.run(["task", "T-1"])).stdout, /Attachments[\s\S]*tax-codes\.xlsx/);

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
  assert.deepEqual(fs.readdirSync(s.ws).filter((n) => n.startsWith("sow")), []);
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
  assert.equal(s.cache("ferris").next[0].title, "Map the tax codes");
});

test("task references in a message: at the end of a sentence too, not inside other words", () => {
  assert.deepEqual(taskRefs("what is the status of T-12."), [12]);
  assert.deepEqual(taskRefs("look at task 7. And t-3?"), [7, 3]);
  assert.deepEqual(taskRefs("move the worker to a t3.large, version t1.5"), []);
});
