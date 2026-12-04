// Talking to Ferris as the signed-in user, through the public surface only: /ferris/v1 (REST) and /ferris/mcp (MCP
// over streamable HTTP, for tools that have no REST route yet). Both take the same Ferris OAuth token.
import { accessToken, apiRequest, resolveApi } from "../auth/session.js";
import { pkg, CliError } from "../paths.js";

export { resolveApi };

/** GET/POST /ferris/v1/<path>. `query` values that are arrays repeat the key. A FormData body (a file upload) is sent
 * as it is; any other body as JSON. */
export async function rest(api, p, { method = "GET", query, body, timeoutMs } = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (v === undefined || v === null || v === "") continue;
    for (const x of Array.isArray(v) ? v : [v]) qs.append(k, String(x));
  }
  const path = `${p.startsWith("/ferris/") ? p : `/ferris/v1${p.startsWith("/") ? "" : "/"}${p}`}${String(qs) ? `?${qs}` : ""}`;
  const init = { method, timeoutMs };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  return apiRequest(api, path, init);
}

/** A tool's JSON payload from a tools/call result (text content holding JSON), or the text itself. */
function toolPayload(result) {
  const parts = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text);
  const text = parts.join("\n");
  if (result?.isError) throw new CliError(text || "the Ferris tool reported an error");
  if (result?.structuredContent) return result.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Parse a streamable-HTTP response: a JSON body, or an SSE stream whose `data:` lines hold JSON-RPC messages. */
async function readRpc(res, id) {
  const type = res.headers.get("content-type") || "";
  const text = await res.text();
  const messages = [];
  if (type.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data) {
        try {
          messages.push(JSON.parse(data));
        } catch {}
      }
    }
  } else if (text) {
    try {
      const j = JSON.parse(text);
      messages.push(...(Array.isArray(j) ? j : [j]));
    } catch {}
  }
  return messages.find((m) => m.id === id) ?? null;
}

const sessions = new Map(); // api -> session id, for this process

async function rpc(api, method, params, { notify = false } = {}) {
  const url = `${api}/ferris/mcp`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(api, { force: attempt > 0 });
    const id = notify ? undefined : Math.floor(Math.random() * 1e9);
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const sid = sessions.get(api);
    if (sid && method !== "initialize") headers["mcp-session-id"] = sid;
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (e) {
      throw new CliError(`could not reach ${api} (${e.cause?.code ?? e.message})`);
    }
    if (res.status === 401 && attempt === 0) continue;
    const newSid = res.headers.get("mcp-session-id");
    if (newSid) sessions.set(api, newSid);
    if (notify) return null;
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new CliError(`Ferris MCP ${method} failed (${res.status}): ${t.slice(0, 200)}`);
    }
    const msg = await readRpc(res, id);
    if (!msg) throw new CliError(`Ferris MCP ${method}: no response`);
    if (msg.error) throw new CliError(`Ferris MCP ${method}: ${msg.error.message || JSON.stringify(msg.error)}`);
    return msg.result;
  }
  return null;
}

async function ensureSession(api) {
  if (sessions.has(api)) return;
  await rpc(api, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "ferris-cli", version: pkg().version },
  });
  await rpc(api, "notifications/initialized", {}, { notify: true });
}

/** Call a customer MCP tool and return its JSON payload. */
export async function callTool(api, name, args = {}) {
  await ensureSession(api);
  return toolPayload(await rpc(api, "tools/call", { name, arguments: args }));
}

export async function listTools(api) {
  await ensureSession(api);
  return (await rpc(api, "tools/list", {}))?.tools ?? [];
}

/** A list from a payload that may be a bare array or wrap it under a common key. */
export function listOf(body, ...keys) {
  if (Array.isArray(body)) return body;
  for (const k of [...keys, "items", "data", "results"]) if (Array.isArray(body?.[k])) return body[k];
  return [];
}
