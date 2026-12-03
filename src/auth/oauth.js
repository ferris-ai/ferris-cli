// The OAuth 2.1 client side of `ferris login`, against Ferris's own authorization server (the one the Ferris MCP server
// uses, under {api}/ferris): discovery (RFC 8414), dynamic client registration (RFC 7591), authorization code with PKCE
// S256 and a loopback redirect (RFC 8252), refresh-token rotation. Public client: no secret.
import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { CliError } from "../paths.js";

export const DEFAULT_API = "https://api.tryferris.app";

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export const randomState = () => b64url(crypto.randomBytes(24));

/** The JWT payload, unverified: only for showing who signed in. The server verifies every request. */
export function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

async function request(url, init, what) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new CliError(`could not reach ${new URL(url).origin} (${e.cause?.code ?? e.message})`);
  }
  let body = null;
  const text = await res.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const why = body?.error_description || body?.detail || body?.error || text.slice(0, 200) || res.statusText;
    const err = new CliError(`${what} failed (${res.status}): ${typeof why === "string" ? why : JSON.stringify(why)}`);
    err.status = res.status;
    err.oauthError = body?.error;
    throw err;
  }
  return body;
}

export async function discover(api) {
  const m = await request(`${api}/ferris/.well-known/oauth-authorization-server`, {}, "Reading Ferris's sign-in settings");
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    if (!m?.[k]) throw new CliError(`Ferris's sign-in settings at ${api} have no ${k}`);
  }
  if (m.code_challenge_methods_supported && !m.code_challenge_methods_supported.includes("S256")) {
    throw new CliError("Ferris's sign-in does not support PKCE S256");
  }
  return m;
}

export async function registerClient(meta, redirectUri) {
  const r = await request(
    meta.registration_endpoint,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Ferris CLI", redirect_uris: [redirectUri] }) },
    "Registering the CLI with Ferris",
  );
  if (!r?.client_id) throw new CliError("Ferris did not return a client id");
  return r.client_id;
}

export function authorizeUrl(meta, { clientId, redirectUri, challenge, state }) {
  const u = new URL(meta.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  return u.toString();
}

async function tokenRequest(meta, form, what) {
  const r = await request(
    meta.token_endpoint,
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() },
    what,
  );
  if (!r?.access_token) throw new CliError(`${what}: no access token in the response`);
  return r;
}

export const exchangeCode = (meta, { code, clientId, redirectUri, verifier }) =>
  tokenRequest(meta, { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }, "Finishing sign-in");

export const refreshTokens = (meta, { refreshToken, clientId }) =>
  tokenRequest(meta, { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }, "Renewing your Ferris sign-in");

const PAGE = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;background:#1b1916;color:#ece6dc;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:28rem;text-align:center}h1{color:#f08a45;font-size:1.4rem}p{color:#a39a8c}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Listen on 127.0.0.1 (random port) for the redirect. Returns {redirectUri, result, close}; result resolves to
 * {code} when a request carries our state, and rejects on an OAuth error that carries it. Other requests are ignored.
 */
export async function loopback(state) {
  let settle;
  const result = new Promise((resolve, reject) => (settle = { resolve, reject }));
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const send = (code, title, body) => res.writeHead(code, { "content-type": "text/html; charset=utf-8" }).end(PAGE(title, body));
    if (u.searchParams.get("state") !== state) {
      send(400, "This sign-in link is not the one the CLI started", "Run <code>ferris login</code> again.");
      return; // ignore stray requests, errors included; keep waiting for the right one
    }
    const err = u.searchParams.get("error");
    if (err) {
      send(400, "Sign-in was not completed", esc(u.searchParams.get("error_description") || err));
      settle.reject(new CliError(`sign-in was not completed: ${u.searchParams.get("error_description") || err}`));
      return;
    }
    const code = u.searchParams.get("code");
    if (!code) {
      send(400, "No sign-in code", "Run <code>ferris login</code> again.");
      return;
    }
    send(200, "You're signed in to Ferris", "You can close this tab and go back to your terminal.");
    settle.resolve({ code });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    result,
    close: () => server.close(),
  };
}

/** Code and state from a pasted redirect URL (for --no-browser). */
export function parsePastedRedirect(text, state) {
  let u;
  try {
    u = new URL(String(text).trim());
  } catch {
    throw new CliError("that is not a web address; paste the whole address of the page you landed on");
  }
  if (u.searchParams.get("error")) throw new CliError(`sign-in was not completed: ${u.searchParams.get("error_description") || u.searchParams.get("error")}`);
  if (u.searchParams.get("state") !== state) throw new CliError("that address is from a different sign-in; run ferris login again");
  const code = u.searchParams.get("code");
  if (!code) throw new CliError("no sign-in code in that address");
  return { code };
}

/** Open the URL in the user's browser. FERRIS_BROWSER names another command (tests use it). Returns false on failure. */
export function openBrowser(url) {
  const custom = process.env.FERRIS_BROWSER;
  const [cmd, args] = custom
    ? [custom, [url]]
    : process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]] // cmd /c start would cut the URL at its first &
        : ["xdg-open", [url]];
  try {
    const p = spawn(cmd, args, { stdio: "ignore", detached: !custom });
    p.on("error", () => {});
    if (!custom) p.unref();
    return true;
  } catch {
    return false;
  }
}
