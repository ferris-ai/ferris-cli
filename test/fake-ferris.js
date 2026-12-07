// A fake Ferris server for the CLI's tests: the /ferris OAuth endpoints, a slice of /ferris/v1, the customer MCP
// endpoint (/ferris/mcp, JSON-RPC over HTTP) and the planned brief routes. Same paths and shapes as web-api. Stricter
// than the real one where it matters: a refresh token works exactly once.
import crypto from "node:crypto";
import http from "node:http";

const b64url = (b) => Buffer.from(b).toString("base64url");

export function sampleData() {
  return {
    orgs: [{ id: "org-1", name: "Acme Delivery", role: "owner" }],
    projects: [
      { id: "p-vertex", name: "Vertex Rollout", organization_id: "org-1", account_name: "Meridian" },
      { id: "p-other", name: "Harbor Reporting", organization_id: "org-1", account_name: "Harbor" },
      { id: "p-elsewhere", name: "Side Thing", organization_id: "org-2" },
    ],
    members: { "p-vertex": [{ user_id: "user-1", name: "Dana Dev", email: "dev@example.test" }], "p-other": [{ user_id: "user-1", name: "Dana Dev" }] },
    actors: {
      "p-vertex": [{ actor_id: "a-dana", display_name: "Dana Dev", actor_type: "member" }, { actor_id: "a-bot", display_name: "Dana Dev", actor_type: "agent" }, { actor_id: "a-sam", display_name: "Sam", actor_type: "member" }],
      "p-other": [{ actor_id: "a-dana2", display_name: "Dana Dev", actor_type: "member" }],
    },
    tasks: {
      "p-vertex": [
        { id: "t1", task_number: 1, title: "Map the tax codes", status: "in_progress", priority: "high", due_date: "2026-11-20", assignees: [{ actor_id: "a-dana", raci_role: "responsible" }], created_by_actor_id: "a-sam" },
        { id: "t2", task_number: 2, title: "Review the nexus memo", status: "backlog", priority: "medium", assignees: [{ actor_id: "a-sam" }], created_by_actor_id: "a-dana" },
        { id: "t3", task_number: 3, title: "Confirm go-live date", status: "pending", priority: "critical", assignees: [{ actor_id: "a-sam" }], created_by_actor_id: "a-sam", mentions: ["a-dana"] },
        { id: "t4", task_number: 4, title: "Someone else's work", status: "pending", priority: "low", assignees: [{ actor_id: "a-sam" }], created_by_actor_id: "a-sam" },
        { id: "t5", task_number: 5, title: "Done already", status: "completed", priority: "low", assignees: [{ actor_id: "a-dana" }], created_by_actor_id: "a-dana" },
      ],
      "p-other": [{ id: "o1", task_number: 7, title: "Board pack draft", status: "review", priority: "medium", assignees: [{ actor_id: "a-dana2" }], created_by_actor_id: "x" }],
    },
    deliverables: {
      "p-vertex": [
        { id: "e1", title: "Taxability matrix", status: "completed", workstream_id: "w1", due_date: "2026-11-20", progress_note: "Signed off by Meridian on Nov 18." },
        { id: "e2", title: "Integration design", status: "in_progress", workstream_id: "w2", due_date: "2026-12-10", progress_note: "Waiting on the ERP field list." },
        { id: "e3", title: "Old scope", status: "cancelled" },
      ],
    },
    workstreams: { "p-vertex": [{ id: "w1", name: "Tax content" }, { id: "w2", name: "Integration" }] },
    milestones: {
      "p-vertex": [
        { id: "m1", name: "Go-live", status: "planned", target_date: "2026-12-15", date_source: "client", deliverable_ids: ["e2"], progress_note: "On track if the field list lands this week." },
        { id: "m2", name: "Design sign-off", status: "met", target_date: "2026-11-21" },
      ],
    },
    requirements: {
      "p-vertex": [
        { id: "r1", title: "Tax every taxable product", status: "confirmed", requirement_type: "business", sort_order: 1 },
        { id: "r2", title: "Post tax to the ERP", status: "done", met_at: "2026-11-25", sort_order: 2 },
      ],
    },
    updates: [
      { type: "client_question", date: "2026-11-11", project_id: "p-vertex", project_name: "Vertex Rollout", task_id: "t3", task_number: 3, title: "Confirm go-live date", reason: "Meridian asked for the date", url: "https://app.example/t3" },
      { type: "assigned", date: "2026-11-10", project_id: "p-other", project_name: "Harbor Reporting", task_id: "o1", task_number: 7, title: "Board pack draft", reason: "assigned to you" },
    ],
    nextActions: { "p-vertex": { focus: [{ task_id: "t1", task_number: 1, title: "Map the tax codes", reason: "unblocks 3 tasks" }], continue: [] } },
    brief: null, // set to an object (and briefPrepSteps) to offer the brief routes
    briefPrepSteps: 0,
    you: { "p-vertex": "a-dana", "p-other": "a-dana2" },
    flow: null, // set to { projectId: [cards] } to offer the Flow routes; a card's digest null means "being prepared"
    flowDigests: {}, // task id -> digest that appears once flowPrepReads reads have passed
    flowPrepReads: 0,
    flowResults: {}, // button -> answer result (default: applied)
    knowledge: [{ document_id: "d1", title: "Kickoff notes", text: "Marco owns the tax codes; Vertex wants them mapped by product family." }],
    knowledgeDown: false,
    // task id -> attachments as list_task_attachments shows them; the file bytes live in `files` by id
    attachments: {
      t1: [
        { id: "a1111111-1111-4111-8111-111111111111", type: "input_file", label: "SOW", filename: "sow.pdf", created_at: "2026-11-02T10:00:00Z" },
        { id: "a2222222-2222-4222-8222-222222222222", type: "draft_artifact", label: "Tax code map", filename: "tax-codes.xlsx", created_at: "2026-11-05T10:00:00Z" },
        { id: "a3333333-3333-4333-8333-333333333333", type: "promoted_artifact", label: null, filename: "../../etc/evil.txt", created_at: "2026-11-06T10:00:00Z" },
      ],
    },
    artifacts: {
      "p-vertex": [
        { id: "d1111111-1111-4111-8111-111111111111", name: "Integration design", filename: "integration-design.docx", size: 12, updated_at: "2026-11-07T10:00:00Z" },
        { id: "d2222222-2222-4222-8222-222222222222", name: "Status report", filename: "status.pdf", size: 9, updated_at: "2026-11-08T10:00:00Z" },
      ],
    },
    files: {
      "a1111111-1111-4111-8111-111111111111": "statement of work",
      "a2222222-2222-4222-8222-222222222222": "draft v3 bytes",
      "a3333333-3333-4333-8333-333333333333": "published",
      "d1111111-1111-4111-8111-111111111111": "design bytes",
      "d2222222-2222-4222-8222-222222222222": "status bytes",
    },
    expiredLinks: false, // true: every /d/ link answers 410, as an expired one does
    // task relations and deliverable relations: {id, source_*_id, target_*_id, relation_type}
    taskRelations: [],
    deliverableRelations: [],
    // task id -> changes, newest first; plan kind -> changes
    taskChanges: {},
    planChanges: {},
    banks: { "p-vertex": [{ name: "vertex-docs", display_name: "Vertex O Series" }] },
    bankResults: { "vertex-docs": [{ text: "Tax codes map to product classes in the Vertex O Series.", title: "Vertex docs: Tax codes" }] },
    orgKnowledge: [{ text: "Our tax practice maps codes per product family.", title: "Practice handbook" }],
    orgContextDenied: false,
    forecast: null, // set to the forecast object the route returns
    whatIf: null,
    orgMembers: { "org-1": [{ user_id: "user-1", name: "Dana Dev", email: "dev@example.test", role: "owner" }, { user_id: "user-2", name: "Riley Park", email: "riley@example.test", role: "member" }] },
    accounts: { "org-1": [{ id: "acc-1", name: "Meridian" }] },
    accountContacts: { "acc-1": [{ id: "ac-1", first_name: "Jordan", last_name: "Lee", email: "jordan@meridian.example" }] },
  };
}

export async function fakeFerris({ ttl = 3600, deny = false, data = sampleData() } = {}) {
  const st = { clients: {}, codes: {}, refresh: {}, access: {}, refreshCalls: 0, revoked: false, uploads: [], calls: [], prepCalls: 0, prepProjects: [], briefReads: 0, flowReads: 0, answers: [], data };
  const mint = (clientId) => {
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const access = `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ sub: "user-1", email: "dev@example.test", aud: "ferris", exp, client_id: clientId }))}.sig${crypto.randomBytes(6).toString("hex")}`;
    const refresh = `rt_${crypto.randomBytes(12).toString("hex")}`;
    st.access[access] = exp;
    st.refresh[refresh] = { clientId, used: false };
    return { access_token: access, token_type: "Bearer", expires_in: ttl, refresh_token: refresh };
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const body = raw.toString("utf8");
    const json = (code, obj, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(obj));
    const base = `http://127.0.0.1:${server.address().port}`;
    st.calls.push(`${req.method} ${u.pathname}`);
    const authed = () => {
      const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
      const exp = st.access[tok];
      return exp && exp >= Date.now() / 1000;
    };

    if (u.pathname === "/ferris/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer: `${base}/ferris`,
        authorization_endpoint: `${base}/ferris/mcp/authorize`,
        token_endpoint: `${base}/ferris/mcp/token`,
        registration_endpoint: `${base}/ferris/mcp/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (u.pathname === "/ferris/mcp/register" && req.method === "POST") {
      const b = JSON.parse(body);
      const id = `client_${Object.keys(st.clients).length + 1}`;
      st.clients[id] = b;
      return json(200, { client_id: id, client_name: b.client_name, redirect_uris: b.redirect_uris });
    }
    if (u.pathname === "/ferris/mcp/authorize") {
      const p = Object.fromEntries(u.searchParams);
      const c = st.clients[p.client_id];
      if (!c || !c.redirect_uris.includes(p.redirect_uri) || p.code_challenge_method !== "S256") return json(400, { detail: "bad authorize" });
      const back = new URL(p.redirect_uri);
      if (deny) back.search = new URLSearchParams({ error: "access_denied", error_description: "The user said no", state: p.state });
      else {
        const code = `code_${crypto.randomBytes(8).toString("hex")}`;
        st.codes[code] = { ...p };
        back.search = new URLSearchParams({ code, state: p.state });
      }
      return res.writeHead(302, { location: back.toString() }).end();
    }
    if (u.pathname === "/ferris/mcp/token" && req.method === "POST") {
      const f = Object.fromEntries(new URLSearchParams(body));
      if (f.grant_type === "authorization_code") {
        const c = st.codes[f.code];
        delete st.codes[f.code];
        const challenge = crypto.createHash("sha256").update(f.code_verifier || "").digest("base64url");
        if (!c || c.client_id !== f.client_id || c.redirect_uri !== f.redirect_uri || c.code_challenge !== challenge) {
          return json(400, { error: "invalid_grant", error_description: "bad code or PKCE" });
        }
        return json(200, mint(f.client_id));
      }
      if (f.grant_type === "refresh_token") {
        st.refreshCalls++;
        const r = st.refresh[f.refresh_token];
        if (st.revoked || !r || r.used || r.clientId !== f.client_id) return json(400, { error: "invalid_grant", error_description: "refresh token reused or revoked" });
        r.used = true;
        return json(200, mint(f.client_id));
      }
      return json(400, { error: "unsupported_grant_type" });
    }

    // ---- everything below needs the bearer token
    if (u.pathname.startsWith("/ferris/v1/") || u.pathname === "/ferris/mcp") {
      if (!authed()) return json(401, { detail: "invalid token" }, { "www-authenticate": "Bearer" });
    }

    if (u.pathname === "/ferris/mcp" && req.method === "POST") {
      st.mcpCalls = (st.mcpCalls ?? 0) + 1;
      const msg = JSON.parse(body);
      if (!msg.id && msg.id !== 0) return res.writeHead(202).end();
      const reply = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result }, msg.method === "initialize" ? { "mcp-session-id": "sess-1" } : {});
      if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ferris-customer-tools" } });
      if (msg.method !== "initialize" && req.headers["mcp-session-id"] !== "sess-1") return json(400, { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "no session" } });
      if (msg.method === "tools/list") return reply({ tools: [{ name: "list_my_recent_updates" }, { name: "get_next_actions" }] });
      if (msg.method === "tools/call") {
        const { name, arguments: a = {} } = msg.params;
        const text = (o) => reply({ content: [{ type: "text", text: JSON.stringify(o) }] });
        if (name === "list_my_recent_updates") {
          const ups = data.updates.filter((x) => !a.project_id || x.project_id === a.project_id);
          return text({ since: "2026-11-09", updates: ups, count: ups.length, has_more: false });
        }
        if (name === "search_project_context") {
          st.searches = [...(st.searches ?? []), { ...a, via: "mcp" }];
          if (data.knowledgeDown) return reply({ content: [{ type: "text", text: "Search failed: unable to reach knowledge service" }], isError: true });
          const results = (data.knowledge ?? []).filter((k) => String(a.query).toLowerCase().split(/\W+/).some((w) => w.length > 3 && k.text.toLowerCase().includes(w)));
          return reply({ content: [{ type: "text", text: "..." }], structuredContent: { results, result_count: results.length, project_id: a.project_id } });
        }
        if (name === "list_task_attachments") {
          const task = (data.tasks[a.project_id] ?? []).find((x) => x.id === a.task_id);
          if (!task) return reply({ content: [{ type: "text", text: `Task not found in this project: ${a.task_id}` }], isError: true });
          return text({ attachments: data.attachments[a.task_id] ?? [] });
        }
        if (name === "get_attachment_download_url" || name === "get_artifact_download_url") {
          const id = a.attachment_id ?? a.artifact_id;
          const pool = name === "get_artifact_download_url" ? data.artifacts[a.project_id] ?? [] : data.attachments[a.task_id] ?? [];
          const item = pool.find((x) => x.id === id);
          if (!item) return reply({ content: [{ type: "text", text: `not found: ${id}` }], isError: true });
          st.links = [...(st.links ?? []), { tool: name, ...a }];
          return text({ url: `${base}/d/${id}`, expires_at: "2026-11-30T00:00:00Z", filename: item.filename, mime_type: null });
        }
        if (name === "list_generated_artifacts") {
          const all = data.artifacts[a.project_id] ?? [];
          const arts = a.format ? all.filter((x) => x.filename.endsWith(`.${a.format}`)) : all;
          return text({ artifacts: arts, count: arts.length, has_more: false });
        }
        if (name === "get_next_actions") {
          if (!a.actor_id) return reply({ content: [{ type: "text", text: '{"error": "Pass actor_id: the session has no actor"}' }], isError: true });
          return text(data.nextActions[a.project_id] ?? { focus: [], continue: [] });
        }
        return reply({ content: [{ type: "text", text: "unknown tool" }], isError: true });
      }
      return json(400, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no method" } });
    }

    let m;
    if ((m = u.pathname.match(/^\/d\/([^/]+)$/))) {
      st.fileAuth = [...(st.fileAuth ?? []), req.headers.authorization ?? null];
      if (data.expiredLinks) return res.writeHead(410, { "content-type": "text/plain" }).end("This link has expired. Ask Ferris for a new link.");
      const bytes = data.files[m[1]];
      if (bytes === undefined) return res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
    }
    if (u.pathname === "/ferris/v1/organizations") return json(200, data.orgs);
    if (u.pathname === "/ferris/v1/projects" && req.method === "GET") {
      st.projectListReads = (st.projectListReads ?? 0) + 1;
      const all = data.projects;
      const limit = Number(u.searchParams.get("limit") || 50);
      const offset = Number(u.searchParams.get("offset") || 0);
      return json(200, { projects: all.slice(offset, offset + limit), count: Math.min(limit, all.length - offset), total: all.length, has_more: offset + limit < all.length });
    }
    // ---- the plan and people routes the CLI's plan and people commands use
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/commit$/)) && req.method === "POST") {
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      if (!t) return json(404, { detail: "Task not found" });
      st.commits = [...(st.commits ?? []), m[2]];
      t.commitment = "committed";
      return json(200, { ...t, project_id: m[1] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/relations$/))) {
      const rels = data.taskRelations.filter((r) => r.source_task_id === m[2] || r.target_task_id === m[2]);
      st.relationReads = [...(st.relationReads ?? []), m[2]];
      return json(200, { relations: rels, count: rels.length });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/changes$/))) {
      st.changeQueries = [...(st.changeQueries ?? []), { task_id: m[2], ...Object.fromEntries(u.searchParams) }];
      const since = u.searchParams.get("since");
      const rows = (data.taskChanges[m[2]] ?? []).filter((c) => !since || c.created_at >= since);
      return json(200, { changes: rows, count: rows.length });
    }
    // the REST lists of attachments and published files: the same payloads as their MCP tools
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/attachments$/)) && req.method === "GET") {
      if (!(data.tasks[m[1]] ?? []).some((x) => x.id === m[2])) return json(404, { detail: `Task not found in this project: ${m[2]}` });
      return json(200, { attachments: data.attachments[m[2]] ?? [] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/artifacts$/))) {
      const all = data.artifacts[m[1]] ?? [];
      const format = u.searchParams.get("format");
      if (format && !["pdf", "docx", "pptx", "xlsx", "csv", "md", "html", "txt"].includes(format)) return json(400, { detail: "'format' must be one of pdf, docx, pptx, xlsx, csv, md, html, txt" });
      const arts = format ? all.filter((x) => x.filename.endsWith(`.${format}`)) : all;
      return json(200, { artifacts: arts, count: arts.length, has_more: false });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/attachments$/)) && req.method === "POST") {
      const name = (body.match(/name="file"; filename="([^"]+)"/) || [])[1];
      const label = (body.match(/name="label"\r\n\r\n([^\r]*)/) || [])[1];
      st.attached = [...(st.attached ?? []), { task_id: m[2], name, label, bytes: raw.length }];
      return json(200, { id: "att-new", task_id: m[2], comment_id: null, label: label ?? null, created_at: "2026-12-03T10:00:00Z", type: "input_file", filename: name });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/changes\/([^/]+)$/))) {
      st.planChangeQueries = [...(st.planChangeQueries ?? []), { kind: m[2], ...Object.fromEntries(u.searchParams) }];
      if (data.planChangesDown?.includes(m[2])) return json(500, { detail: "change history unavailable" });
      const since = u.searchParams.get("since");
      const rows = (data.planChanges[m[2]] ?? []).filter((c) => !since || Date.parse(c.created_at) >= Date.parse(since));
      return json(200, { changes: rows, count: rows.length });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/software-banks$/))) {
      st.bankListReads = (st.bankListReads ?? 0) + 1;
      return json(200, { banks: data.banks[m[1]] ?? [], project_id: m[1] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/software-context$/))) {
      st.bankSearches = [...(st.bankSearches ?? []), Object.fromEntries(u.searchParams)];
      const results = data.bankResults[u.searchParams.get("bank")] ?? [];
      return json(200, { results, result_count: results.length });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/organizations\/([^/]+)\/context$/))) {
      st.orgSearches = [...(st.orgSearches ?? []), { org: m[1], ...Object.fromEntries(u.searchParams) }];
      if (data.orgContextDenied) return json(403, { detail: "Organization members only" });
      return json(200, { results: data.orgKnowledge, result_count: data.orgKnowledge.length, organization_id: m[1] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/forecast$/))) {
      return data.forecast ? json(200, data.forecast) : json(404, { detail: "This project has no forecast and no tasks yet." });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/forecast\/what-if$/)) && req.method === "POST") {
      st.whatIfs = [...(st.whatIfs ?? []), JSON.parse(body)];
      return json(200, data.whatIf ?? {});
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/organizations\/([^/]+)\/invitations$/)) && req.method === "POST") {
      const b = JSON.parse(body);
      st.invites = [...(st.invites ?? []), { org: m[1], ...b }];
      return json(200, { invitation_id: "inv-1", email: b.email, role: b.role ?? "member" });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/organizations\/([^/]+)\/members$/))) {
      return json(200, { members: data.orgMembers[m[1]] ?? [], count: (data.orgMembers[m[1]] ?? []).length });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/organizations\/([^/]+)\/accounts$/))) {
      return json(200, { accounts: data.accounts[m[1]] ?? [], count: 0 });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/accounts\/([^/]+)\/contacts$/))) {
      if (req.method === "POST") {
        const b = JSON.parse(body);
        st.newContacts = [...(st.newContacts ?? []), { account: m[1], ...b }];
        return json(200, { id: "ac-new", ...b });
      }
      return json(200, { contacts: data.accountContacts[m[1]] ?? [], count: 0 });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/contacts$/)) && req.method === "POST") {
      const b = JSON.parse(body);
      st.projectContacts = [...(st.projectContacts ?? []), { project: m[1], ...b }];
      return json(200, { project_id: m[1], ...b });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/members$/)) && req.method === "POST") {
      const b = JSON.parse(body);
      st.memberAdds = [...(st.memberAdds ?? []), { project: m[1], ...b }];
      (data.members[m[1]] ??= []).push({ user_id: b.user_id });
      return json(200, { project_id: m[1], user_id: b.user_id });
    }
    if (u.pathname === "/ferris/v1/projects" && req.method === "POST") {
      const b = JSON.parse(body);
      st.newProjects = [...(st.newProjects ?? []), b];
      const p = { id: `p-new-${st.newProjects.length}`, name: b.name, organization_id: b.organization_id, project_lifecycle: "draft", ...(b.account_id ? { account_id: b.account_id } : {}) };
      data.projects.push(p);
      return json(200, { project: p, app_url: `${base}/app/projects/${p.id}` });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)$/)) && req.method === "PATCH") {
      const p = data.projects.find((x) => x.id === m[1]);
      if (!p) return json(404, { detail: "Project not found or you do not have access" });
      const b = JSON.parse(body);
      st.projectPatches = [...(st.projectPatches ?? []), { id: m[1], ...b }];
      Object.assign(p, b);
      return json(200, p);
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/deliverables\/([^/]+)\/relations$/))) {
      st.deliverableRelationReads = [...(st.deliverableRelationReads ?? []), m[2]];
      const rels = data.deliverableRelations.filter((r) => r.source_deliverable_id === m[2] || r.target_deliverable_id === m[2]);
      return json(200, { relations: rels, count: rels.length });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/members$/))) return json(200, { members: data.members[m[1]] ?? [], count: 0 });
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/actors$/))) {
      st.actorReads = (st.actorReads ?? 0) + 1;
      const actors = (data.actors[m[1]] ?? []).map((a) => ({ ...a, is_you: a.actor_id === data.you[m[1]] }));
      return json(200, { actors, count: actors.length });
    }
    if (u.pathname === "/ferris/v1/me/recent-updates") {
      const pid = u.searchParams.get("project_id");
      const ups = data.updates.filter((x) => !pid || x.project_id === pid);
      return json(200, { since: "2026-11-09", updates: ups, count: ups.length, has_more: false });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/next-actions$/))) {
      st.nextActionReads = (st.nextActionReads ?? 0) + 1;
      return json(200, data.nextActions[m[1]] ?? { focus: [], continue: [] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)$/)) && req.method === "GET") {
      const p = data.projects.find((x) => x.id === m[1]);
      return p ? json(200, p) : json(404, { detail: "Project not found or you do not have access" });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/(deliverables|milestones|workstreams|requirements)(?:\/([^/]+))?$/))) {
      if (data.goneProjects?.includes(m[1])) return json(404, { detail: "Project not found or you do not have access" });
      const rows = (data[m[2]][m[1]] ??= []);
      if (!m[3]) return json(200, { [m[2]]: rows, count: rows.length });
      const row = rows.find((x) => x.id === m[3]);
      if (!row) return json(404, { detail: "Not found" });
      if (req.method === "PATCH") {
        const patch = JSON.parse(body);
        st.planPatches = [...(st.planPatches ?? []), { kind: m[2], id: m[3], ...patch }];
        Object.assign(row, patch);
      }
      if (req.method === "DELETE") {
        st.planDeletes = [...(st.planDeletes ?? []), { kind: m[2], id: m[3] }];
        row.status = "cancelled";
      }
      return json(200, row);
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/request$/)) && req.method === "PUT") {
      // like the real route: only a client's task (a contact its one Responsible) carries a request
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      const contacts = new Set((data.actors[m[1]] ?? []).filter((a) => a.actor_type === "contact").map((a) => a.actor_id));
      if (!t?.assignees?.some((a) => a.raci_role === "responsible" && contacts.has(a.actor_id))) {
        return json(400, { detail: "Only a client's task carries a request: make the client contact its one Responsible first." });
      }
      const b = JSON.parse(body);
      const reqs = ((data.requests ??= {})[m[2]] ??= { current_round: null, rounds: [] });
      const cur = reqs.rounds.find((x) => x.round === reqs.current_round);
      // on a task the client has, the write is a follow-up: the next round goes out, once they've answered
      if (t.portal_task_state === "sent") {
        if (!cur?.responses?.length) return json(400, { detail: "The client hasn't answered this round yet: wait for their answer, then ask a follow-up" });
        const round = { round: (cur?.round ?? 0) + 1, ask: b.ask ?? null, questions: b.questions ?? [], sent_at: "2026-12-01T10:00:00Z", responses: [] };
        reqs.rounds.push(round);
        reqs.current_round = round.round;
        st.requestWrites = [...(st.requestWrites ?? []), { task_id: m[2], ...b }];
        return json(200, { task_id: m[2], round: round.round, ask: round.ask, questions: round.questions, sent: true });
      }
      if (cur?.sent_at) return json(400, { detail: "This round has already gone to the client: a person changes it on the task." });
      st.requestWrites = [...(st.requestWrites ?? []), { task_id: m[2], ...b }];
      const round = cur ?? { round: 1, ask: null, questions: [], sent_at: null, responses: [] };
      if (!cur) reqs.rounds.push(round), (reqs.current_round = 1);
      if ("ask" in b) round.ask = b.ask;
      if ("questions" in b) round.questions = b.questions;
      return json(200, { task_id: m[2], round: round.round, ask: round.ask, questions: round.questions });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/request\/send$/)) && req.method === "POST") {
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      const reqs = data.requests?.[m[2]];
      const cur = reqs?.rounds.find((x) => x.round === reqs.current_round);
      if (t && !(cur?.ask || cur?.questions?.length)) return json(400, { detail: "It asks the client nothing yet: write the ask or questions first" });
      // like the real send: staged (or taken back), agreed and open
      if (!t || !["needs_review", "ready_to_send"].includes(t.portal_task_state) || (t.commitment ?? "committed") !== "committed" || ["completed", "cancelled"].includes(t.status)) {
        return json(409, { detail: "That task cannot be sent. It must be staged for review first, and it may already be live in the portal." });
      }
      t.portal_task_state = "sent";
      cur.sent_at = "2026-12-01T09:00:00Z";
      st.sends = [...(st.sends ?? []), m[2]];
      return json(200, { task_id: m[2], portal_task_state: "sent" });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/request\/unsend$/)) && req.method === "POST") {
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      // like the real unsend: only a live task comes back, and the round keeps its sent_at
      if (!t || t.portal_task_state !== "sent") return json(400, { detail: "That task is not live on the client portal, so there is nothing to take back" });
      t.portal_task_state = "ready_to_send";
      st.unsends = [...(st.unsends ?? []), m[2]];
      return json(200, { task_id: m[2], portal_task_state: "ready_to_send" });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/requests$/))) {
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      return json(200, { task_id: m[2], portal_task_state: t?.portal_task_state ?? null, ...(data.requests?.[m[2]] ?? { current_round: null, rounds: [] }) });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)\/comments$/))) {
      st.comments ??= [];
      if (req.method === "POST") {
        const c = { id: `c${st.comments.length + 1}`, task_id: m[2], ...JSON.parse(body) };
        st.comments.push(c);
        return json(200, c);
      }
      return json(200, { comments: st.comments.filter((c) => c.task_id === m[2]), count: 0 });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks\/([^/]+)$/))) {
      const t = (data.tasks[m[1]] ?? []).find((x) => x.id === m[2]);
      if (!t) return json(404, { detail: "Task not found" });
      if (req.method === "PATCH") {
        const patch = JSON.parse(body);
        st.patches ??= [];
        st.patches.push({ task_id: m[2], ...patch });
        const { resolution, reason, ...fields } = patch;
        Object.assign(t, fields);
      }
      // like the real route: the task read leaves out portal_task_state
      const { portal_task_state, ...shown } = t;
      return json(200, { ...shown, project_id: m[1], description: "Map each product to its Vertex tax code." });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks$/)) && req.method === "POST") {
      const b = JSON.parse(body);
      const rows = (data.tasks[m[1]] ??= []);
      const t = { id: `t-new-${rows.length + 1}`, task_number: 100 + rows.length, status: "pending", created_by_actor_id: data.you[m[1]], ...b };
      rows.push(t);
      st.created = [...(st.created ?? []), b];
      return json(200, { ...t, project_id: m[1] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/tasks$/))) {
      st.taskLists = [...(st.taskLists ?? []), Object.fromEntries(u.searchParams)];
      const status = u.searchParams.getAll("status");
      const del = u.searchParams.get("deliverable_id");
      const mentioned = u.searchParams.get("mentioned_actor_id");
      const tasks = (data.tasks[m[1]] ?? [])
        // like the real route: one kind at a time (general by default), and no cancelled tasks unless asked
        .filter((t) => (t.kind ?? "general") === (u.searchParams.get("kind") || "general"))
        .filter((t) => (status.length ? status.includes(t.status) : t.status !== "cancelled"))
        .filter((t) => !mentioned || (t.mentions || []).includes(mentioned))
        .filter((t) => !del || t.deliverable_id === del)
        // an older server (noCommitment) ignores the filter, as FastAPI ignores an unknown query parameter
        .filter((t) => data.noCommitment || !u.searchParams.get("commitment") || (t.commitment ?? "committed") === u.searchParams.get("commitment"))
        // like the real route: every row carries its commitment
        .map(({ mentions, ...t }) => ({ ...t, ...(data.noCommitment ? {} : { commitment: t.commitment ?? "committed" }), project_id: m[1] }));
      // like the real route: limit/offset pages, no has_more
      const limit = Number(u.searchParams.get("limit") || 50);
      const offset = Number(u.searchParams.get("offset") || 0);
      const page = tasks.slice(offset, offset + limit);
      return json(200, { tasks: page, count: page.length });
    }
    if (u.pathname === "/ferris/v1/documents" && req.method === "POST") {
      const name = (body.match(/filename="([^"]+)"/) || [])[1];
      const field = (k) => (body.match(new RegExp(`name="${k}"\\r\\n\\r\\n([^\\r]+)`)) || [])[1];
      const project = field("project_id");
      const replace = field("replace_document_id");
      const kickoff = field("kickoff") === "true";
      st.docs ??= [];
      if (name === "broken.md") return json(422, { detail: "could not read it" });
      if (name === "locked.md") return json(403, { detail: "You don't have access to this project" });
      if (name === "busy.md") return json(429, { detail: "Too many requests" });
      if (replace) {
        // like the real service: the document keeps its id and takes the new content
        const doc = st.docs.find((d) => d.id === replace && d.project === project);
        if (!doc) return json(404, { detail: "Document not found" });
        st.uploads.push({ name, project, replaced: replace, ...(kickoff ? { kickoff: true } : {}) });
        return json(200, { id: replace, filename: name });
      }
      // like the real service: a second document with a name the project already has is refused, naming the first
      const taken = st.docs.find((d) => d.project === project && d.name === name);
      if (taken) return json(409, { detail: `${name} already exists as document ${taken.id}. Pass that id as replace_document_id to replace it.` });
      const id = `00000000-0000-4000-8000-${String(st.docs.length + 1).padStart(12, "0")}`;
      st.docs.push({ id, name, project });
      if (name === "late.md" && kickoff && !st.lateOnce) {
        // like the real route: the file is stored, then adding it to the kickoff fails once
        st.lateOnce = true;
        st.uploads.push({ name, project, stored: true });
        return json(503, { detail: `Kickoff update failed: the file was uploaded as project document ${id}, but it could not be added to the kickoff; try again with replace_document_id` });
      }
      st.uploads.push({ name, project, ...(kickoff ? { kickoff: true } : {}) });
      return json(200, { id, filename: name });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/context$/))) {
      const a = { project_id: m[1], query: u.searchParams.get("query"), limit: Number(u.searchParams.get("limit")) };
      st.searches = [...(st.searches ?? []), { ...a, via: "rest" }];
      if (data.knowledgeDown) return json(502, { detail: "Search failed: unable to reach knowledge service" });
      const results = (data.knowledge ?? []).filter((k) => String(a.query).toLowerCase().split(/\W+/).some((w) => w.length > 3 && k.text.toLowerCase().includes(w)));
      return json(200, { results, result_count: results.length, project_id: m[1] });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/flow\/cards$/))) {
      if (!data.flow) return json(404, { detail: "Not Found" });
      st.flowReads++;
      const all = (data.flow[m[1]] ?? []).map((c) => (c.digest == null && st.flowReads > data.flowPrepReads && data.flowDigests[c.task_id] ? { ...c, digest: data.flowDigests[c.task_id] } : c));
      const start = u.searchParams.get("start");
      const ordered = start ? [...all.filter((c) => c.task_id === start), ...all.filter((c) => c.task_id !== start)] : all;
      const limit = Number(u.searchParams.get("limit") || 8);
      const items = ordered.slice(0, limit);
      return json(200, { project_id: m[1], items, more: ordered.length - items.length, finish: "2026-12-01", preparing: items.filter((c) => c.digest == null).length, ...(data.flowPaused ? { paused: true } : {}) });
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/projects\/([^/]+)\/flow\/cards\/([^/]+)\/answer$/)) && req.method === "POST") {
      if (!data.flow) return json(404, { detail: "Not Found" });
      const answer = JSON.parse(body || "{}");
      st.answers.push({ project_id: m[1], task_id: m[2], ...answer });
      const r = data.flowResults[answer.button] ?? { status: "applied", task_id: m[2], button: answer.button, summary: "Done", others_not_told: false };
      if (r.status === "applied") data.flow[m[1]] = (data.flow[m[1]] ?? []).filter((c) => c.task_id !== m[2]);
      return json(200, r);
    }
    if ((m = u.pathname.match(/^\/ferris\/v1\/organizations\/([^/]+)\/briefs\/today(\/prep)?$/))) {
      if (!data.brief) return json(404, { detail: "Not Found" });
      const pid = u.searchParams.get("project_id");
      if (m[2]) {
        st.prepCalls++;
        st.prepProjects.push(pid);
      } else st.briefReads++;
      const preparing = st.prepCalls > 0 && st.briefReads < data.briefPrepSteps;
      if (!pid) return json(200, { ...data.brief, preparing });
      // a project's view, as web-api builds it
      const b = data.brief;
      const mine = (x) => x.project_id === pid;
      const open = (b.moves || []).filter((x) => !x.done);
      return json(200, {
        for_date: b.for_date,
        project: (b.projects || []).find(mine) ?? null,
        counts: { moves: open.filter(mine).length, done: 0, day_moves: open.length },
        moves: (b.moves || []).filter(mine),
        quick_calls: (b.quick_calls || []).filter(mine),
        since_this_morning: [],
        coming_up: { meetings: [], deadlines: (b.coming_up?.deadlines || []).filter(mine) },
        other_projects: { moves: open.filter((x) => !mine(x)).length, quick_calls: (b.quick_calls || []).filter((x) => !mine(x)).length },
        preparing,
      });
    }
    json(404, { detail: "Not Found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { st, api: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
