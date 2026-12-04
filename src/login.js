// ferris login / logout / whoami: sign the CLI in to Ferris. The agents' own MCP sign-ins are separate (ferris connect).
import { parseArgs } from "node:util";
import { authorizeUrl, discover, exchangeCode, loopback, openBrowser, parsePastedRedirect, pkcePair, randomState, registerClient } from "./auth/oauth.js";
import { apiRequest, credentialFrom, resolveApi } from "./auth/session.js";
import { loadCredential, removeCredential, saveCredential as storeSave, storeLabel, writeConfig } from "./auth/store.js";
import { CliError, pkg } from "./paths.js";
import { setupAfterLogin } from "./ferris/onboard.js";
import { removeFerrisSkill } from "./ferris/skill.js";
import { ask, banner, ferrisWheel, closePrompts, info, line, ok, spin, ui, warn } from "./ui.js";

export const LOGIN_HELP = `ferris login [--api URL] [--no-browser] [--no-setup]
  Sign the CLI in to Ferris in your browser. The sign-in is kept in the macOS Keychain (or the system keyring, or
  ~/.config/ferris/credentials.json with owner-only access). --api picks another Ferris environment (default
  https://api.tryferris.app, or FERRIS_API_URL). --no-browser prints the address to open on any device and asks you
  to paste back the address you land on. In a terminal, a short setup follows (link this workspace, teach your agents
  the ferris commands, connect them to Ferris, session-start reminders); every step is listed and can be skipped.
  --no-setup, or no terminal, only signs in.
ferris logout [--api URL]      remove the sign-in from this computer
ferris whoami [--api URL] [--json]   who you are signed in as, and your organizations`;

const WAIT_MS = 10 * 60 * 1000;

function header(title) {
  line("");
  line(`  ${ui.accent("●")} ${ui.bold(title)}`);
  line("");
}

export async function runLogin(args) {
  const { values } = parseArgs({ args, options: { api: { type: "string" }, "no-browser": { type: "boolean" }, "no-setup": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return line(LOGIN_HELP), 0;
  const api = resolveApi(values.api);
  const prev = loadCredential(api);
  const guided = ui.interactive && !values["no-setup"];
  // the first sign-in in a terminal is a first run of the signed-in side: the full banner, as ferris setup has
  if (guided && !prev) {
    line(banner({ version: pkg().version, tagline: "Ferris · your delivery projects, in your agent" }));
    await ferrisWheel();
  }
  else header("ferris login");
  if (prev?.email) info(`Signed in as ${prev.email} already; signing in again replaces it`);
  if (values["no-browser"] && !process.stdin.isTTY) throw new CliError("--no-browser asks you to paste the address back, so it needs a terminal");
  await signIn(api, { noBrowser: values["no-browser"] });
  if (guided) return setupAfterLogin(api);
  line(`  ${ui.dim("Next:")} ${ui.accent("ferris link")} ${ui.dim("in your workspace, to connect it to a Ferris project")}`);
  line("");
  return 0;
}

/** The browser sign-in itself, for ferris login and ferris setup. Returns the stored credential. */
export async function signIn(api, { noBrowser = false } = {}) {
  const meta = await spin(`Contacting Ferris ${ui.dim(api)}`, () => discover(api), { done: null });
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const lb = await loopback(state);
  try {
    const clientId = await registerClient(meta, lb.redirectUri);
    const url = authorizeUrl(meta, { clientId, redirectUri: lb.redirectUri, challenge, state });

    let code;
    if (noBrowser) {
      line(`  Open this address on any device and approve the sign-in:`);
      line(`  ${ui.accent(url)}`);
      line("");
      line(ui.dim("  If that device is not this one, the last page will not load: copy its address and paste it here."));
      const pasted = ask("Address of the page you landed on").then((t) => parsePastedRedirect(t, state));
      pasted.catch(() => {});
      try {
        ({ code } = await withTimeout(Promise.race([lb.result, pasted]), WAIT_MS));
      } finally {
        closePrompts();
      }
    } else {
      if (openBrowser(url)) line(`  Your browser is opening Ferris to sign in. ${ui.dim("If it does not, open:")}`);
      else line("  Open this address to sign in:");
      line(`  ${ui.accent(url)}`);
      line("");
      ({ code } = await spin("Waiting for you to approve in the browser", () => withTimeout(lb.result, WAIT_MS), { done: null, minMs: 0 }));
    }

    const tokens = await spin("Finishing sign-in", () => exchangeCode(meta, { code, clientId, redirectUri: lb.redirectUri, verifier }), { done: null });
    const cred = credentialFrom(tokens, { api, clientId });
    if (!cred.refresh_token) warn("Ferris returned no refresh token; you will need to sign in again in an hour");
    saveCredential(api, cred);
    writeConfig({ api });
    ok(`Signed in as ${ui.bold(cred.email || cred.user_id || "you")} ${ui.dim(`· ${api}`)}`);
    info(`Kept in the ${storeLabel()}`);
    line("");
    return cred;
  } finally {
    lb.close();
  }
}

function withTimeout(p, ms) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, reject) => (t = setTimeout(() => reject(new CliError("timed out waiting for the browser sign-in; run ferris login again")), ms))),
  ]);
}

/** Store errors (a locked keychain, no keyring daemon) become plain CLI errors. */
function saveCredential(api, cred) {
  try {
    storeSave(api, cred);
  } catch (e) {
    throw new CliError(e.message);
  }
}

export async function runLogout(args) {
  const { values } = parseArgs({ args, options: { api: { type: "string" } } });
  const api = resolveApi(values.api);
  const c = loadCredential(api);
  if (!c) {
    info(`Not signed in to ${api}`);
    return 0;
  }
  removeCredential(api);
  ok(`Signed out${c.email ? ` ${c.email}` : ""} ${ui.dim(`· ${api}`)}`);
  const removed = await removeFerrisSkill().catch(() => []);
  if (removed.length) info("Removed the ferris skill from your agents");
  info("This computer no longer holds the sign-in. Agents you connected to Ferris keep their own sign-in.");
  return 0;
}

const orgList = (body) => {
  const list = Array.isArray(body) ? body : body?.organizations ?? body?.items ?? body?.data ?? body?.results ?? [];
  return Array.isArray(list) ? list : [];
};

export async function runWhoami(args) {
  const { values } = parseArgs({ args, options: { api: { type: "string" }, json: { type: "boolean" } } });
  const api = resolveApi(values.api);
  const c = loadCredential(api);
  if (!c) {
    if (values.json) line(JSON.stringify({ api, signed_in: false }));
    else info(`Not signed in to ${api} · ${ui.accent("ferris login")}`);
    return 1;
  }
  const orgs = orgList(await apiRequest(api, "/ferris/v1/organizations"));
  const after = loadCredential(api) ?? c;
  if (values.json) {
    line(JSON.stringify({ api, signed_in: true, email: after.email, user_id: after.user_id, organizations: orgs }, null, 1));
    return 0;
  }
  line("");
  ok(`Signed in as ${ui.bold(after.email || after.user_id)} ${ui.dim(`· ${api}`)}`);
  if (!orgs.length) info("No organizations yet");
  for (const o of orgs) info(`${o.name ?? o.organization_name ?? o.id}${o.role ? ui.dim(` · ${o.role}`) : ""}`);
  line("");
  return 0;
}
