// ferris login / whoami / logout against a fake Ferris OAuth server (same endpoints and shapes as web-api's /ferris
// authorization server). Never touches a real Ferris environment, the Keychain or the user's config.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeFerris, sampleData } from "./fake-ferris.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "ferris.js");

const twoOrgs = () => ({ ...sampleData(), orgs: [{ id: "org-1", name: "Acme Delivery" }, { id: "org-2", name: "Side Project" }] });

function sandbox(api) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ferris-auth-")));
  // the "browser": follows the authorize redirect to the CLI's loopback listener, like a user approving
  const browser = path.join(root, "browser.mjs");
  fs.writeFileSync(browser, "#!/usr/bin/env node\nawait fetch(process.argv[2]).catch(() => {});\n", { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: root,
    FERRIS_CONFIG_DIR: path.join(root, "config"),
    FERRIS_CREDENTIAL_STORE: "file",
    FERRIS_API_URL: api,
    FERRIS_BROWSER: browser,
    NO_COLOR: "1",
  };
  delete env.FORCE_COLOR;
  const run = (...args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const credFile = path.join(env.FERRIS_CONFIG_DIR, "credentials.json");
  const cred = () => JSON.parse(fs.readFileSync(credFile, "utf8"))[api];
  return { root, env, run, credFile, cred };
}

test("login: registers, signs in with PKCE through the browser, stores the sign-in privately and never prints a token", async (t) => {
  const f = await fakeFerris({ data: twoOrgs() });
  t.after(f.close);
  const s = sandbox(f.api);
  const r = await s.run("login");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /Signed in as dev@example\.test/);
  const c = s.cred();
  assert.equal(c.client_id, "client_1");
  assert.match(c.refresh_token, /^rt_/);
  assert.equal(c.email, "dev@example.test");
  assert.equal(fs.statSync(s.credFile).mode & 0o777, 0o600);
  assert.ok(!r.stdout.includes(c.refresh_token) && !r.stdout.includes(c.access_token), "tokens are never printed");
  assert.match(f.st.clients.client_1.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.env.FERRIS_CONFIG_DIR, "config.json"), "utf8")).api, f.api);

  const w = await s.run("whoami");
  assert.equal(w.status, 0, w.stderr);
  assert.match(w.stdout, /dev@example\.test/);
  assert.match(w.stdout, /Acme Delivery/);
  const j = JSON.parse((await s.run("whoami", "--json")).stdout);
  assert.deepEqual(j.organizations.map((o) => o.name), ["Acme Delivery", "Side Project"]);
  assert.equal(f.st.refreshCalls, 0, "a fresh access token is reused, not renewed");

  const d = await s.run("doctor");
  assert.match(d.stdout, /Ferris: signed in as dev@example\.test/);
});

test("an expired access token is renewed once, the rotated refresh token is stored, and parallel commands share it", async (t) => {
  const f = await fakeFerris({ ttl: 30 }); // under the 60 s margin: every command needs a renewal
  t.after(f.close);
  const s = sandbox(f.api);
  assert.equal((await s.run("login")).status, 0);
  const before = s.cred().refresh_token;
  // two commands at once: with the lock, one renews and the other reuses its result; without it the second would
  // present the already-used refresh token and Ferris would revoke the sign-in
  const [a, b] = await Promise.all([s.run("whoami"), s.run("whoami")]);
  assert.equal(a.status, 0, a.stderr);
  assert.equal(b.status, 0, b.stderr);
  assert.notEqual(s.cred().refresh_token, before, "the rotated refresh token is stored");
  assert.ok(f.st.refreshCalls >= 1);
  const again = await s.run("whoami");
  assert.equal(again.status, 0, again.stderr);
});

test("a revoked sign-in is removed with a clear message; logout removes it locally", async (t) => {
  const f = await fakeFerris({ ttl: 30 });
  t.after(f.close);
  const s = sandbox(f.api);
  assert.equal((await s.run("login")).status, 0);
  f.st.revoked = true;
  const r = await s.run("whoami");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /expired or was revoked · run ferris login/);
  assert.equal(s.cred(), undefined, "the dead credential is removed");

  f.st.revoked = false;
  assert.equal((await s.run("login")).status, 0);
  const out = await s.run("logout");
  assert.equal(out.status, 0);
  assert.match(out.stdout, /Signed out dev@example\.test/);
  assert.equal(s.cred(), undefined);
  assert.equal((await s.run("whoami")).status, 1);
  assert.match((await s.run("logout")).stdout, /Not signed in/);
});

test("login reports a declined sign-in, and refuses a plain-http API that is not local", async (t) => {
  const f = await fakeFerris({ deny: true });
  t.after(f.close);
  const s = sandbox(f.api);
  const r = await s.run("login");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /sign-in was not completed: The user said no/);
  assert.ok(!fs.existsSync(s.credFile));
  const bad = await s.run("login", "--api", "http://ferris.example.com");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /must use https/);
});
