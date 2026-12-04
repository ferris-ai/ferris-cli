// A signed-in session: which Ferris API, a fresh access token, and authenticated requests to /ferris/v1.
// Refresh tokens rotate and Ferris revokes the whole sign-in when one is reused after a few seconds, so every refresh
// runs under a lock file and re-reads the stored credential first: two ferris processes never refresh the same token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "../paths.js";
import { DEFAULT_API, discover, jwtClaims, refreshTokens } from "./oauth.js";
import { configDir, loadCredential, readConfig, removeCredential, saveCredential } from "./store.js";

const SKEW_S = 60;

export function normalizeApi(u) {
  let url;
  try {
    url = new URL(String(u));
  } catch {
    throw new CliError(`not a URL: ${u}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new CliError(`the Ferris API must use https: ${u}`);
  return url.origin;
}

/** --api, then FERRIS_API_URL, then the API last signed in to, then production. */
export const resolveApi = (flag) => normalizeApi(flag || process.env.FERRIS_API_URL || readConfig().api || DEFAULT_API);

/** The credential as stored from a token response. */
export function credentialFrom(tokens, { api, clientId, previous = {} }) {
  const claims = jwtClaims(tokens.access_token);
  return {
    api,
    client_id: clientId,
    access_token: tokens.access_token,
    expires_at: Math.floor(Date.now() / 1000) + Number(tokens.expires_in || 3600),
    refresh_token: tokens.refresh_token || previous.refresh_token,
    user_id: claims.sub ?? previous.user_id,
    email: claims.email ?? previous.email,
    signed_in_at: previous.signed_in_at ?? new Date().toISOString(),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Whether the process that wrote a lock ("pid:host:time:random") is still running. */
function alive(owner) {
  const [p, host] = String(owner).split(":");
  const pid = Number(p);
  if (!pid || host !== os.hostname()) return true; // half-written, or another machine's: only age clears it
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// stale when its process is gone, or only well after the slowest renewal (discovery and token request, 20s timeout each)
async function withLock(fn, { waitMs = 45000, staleMs = 90000 } = {}) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const lock = path.join(configDir(), "refresh.lock");
  const mine = `${process.pid}:${os.hostname()}:${Date.now()}:${Math.random()}`;
  const start = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs || !alive(fs.readFileSync(lock, "utf8"))) fs.unlinkSync(lock);
      } catch {}
      if (Date.now() - start > waitMs) throw new CliError("another ferris command is renewing your sign-in; try again in a moment");
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(lock, "utf8") === mine) fs.unlinkSync(lock); // never another process's lock
    } catch {}
  }
}

const fresh = (c) => c?.access_token && c.expires_at - SKEW_S > Date.now() / 1000;

/** A valid access token for the API, renewing it when needed. Throws "not signed in" when there is no credential. */
export async function accessToken(api, { force = false } = {}) {
  const c = loadCredential(api);
  if (!c) throw new CliError(`not signed in to ${api} · run ferris login`);
  if (!force && fresh(c)) return c.access_token;
  return withLock(async () => {
    const now = loadCredential(api); // another process may have renewed it while we waited
    if (!now) throw new CliError(`not signed in to ${api} · run ferris login`);
    if (!force && fresh(now)) return now.access_token;
    if (force && now.access_token !== c.access_token && fresh(now)) return now.access_token;
    if (!now.refresh_token) throw new CliError("your Ferris sign-in can't be renewed · run ferris login");
    let tokens;
    try {
      tokens = await refreshTokens(await discover(api), { refreshToken: now.refresh_token, clientId: now.client_id });
    } catch (e) {
      if (e.oauthError === "invalid_grant" || e.oauthError === "invalid_client") {
        removeCredential(api);
        throw new CliError("your Ferris sign-in expired or was revoked · run ferris login");
      }
      throw e;
    }
    // store the rotated refresh token before anything uses the new access token
    try {
      saveCredential(api, credentialFrom(tokens, { api, clientId: now.client_id, previous: now }));
    } catch (e) {
      // the old refresh token is spent: say so now rather than fail obscurely on the next renewal
      throw new CliError(`your sign-in was renewed but could not be saved (${e.message}) · run ferris login, or set FERRIS_CREDENTIAL_STORE=file`);
    }
    return tokens.access_token;
  });
}

/** GET/POST a Ferris REST path (e.g. /ferris/v1/organizations) as the signed-in user; renews once on a 401. */
export async function apiRequest(api, p, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const token = await accessToken(api, { force: attempt > 0 });
    let res;
    try {
      const { timeoutMs, ...rest } = init;
      res = await fetch(`${api}${p}`, {
        ...rest,
        headers: { ...(init.headers || {}), authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs ?? 30000),
      });
    } catch (e) {
      throw new CliError(`could not reach ${api} (${e.cause?.code ?? e.message})`);
    }
    if (res.status === 401 && attempt === 0) continue;
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {}
    if (!res.ok) {
      const why = body?.detail || body?.error_description || body?.error || text.slice(0, 200) || res.statusText;
      throw Object.assign(new CliError(`${p} failed (${res.status}): ${typeof why === "string" ? why : JSON.stringify(why)}`), { status: res.status });
    }
    return body;
  }
}
