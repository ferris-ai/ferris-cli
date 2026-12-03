// Where the CLI keeps its Ferris sign-in. One credential per API base URL:
//   macOS   the login Keychain (service "ferris-cli", account = API URL), written through `security -i` on stdin so the
//           secret never appears in a process list (`security -i` reads lines of at most 4096 bytes)
//   Linux   libsecret through `secret-tool` (secret read from stdin), when it is installed
//   else    <config dir>/credentials.json, mode 0600
// FERRIS_CREDENTIAL_STORE=keychain|secret-tool|file picks one (tests use file). The non-secret config (which API is
// current) lives in <config dir>/config.json.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SERVICE = "ferris-cli";

export function configDir() {
  if (process.env.FERRIS_CONFIG_DIR) return path.resolve(process.env.FERRIS_CONFIG_DIR);
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "ferris");
}

const has = (cmd) => spawnSync(cmd, ["--help"], { stdio: "ignore" }).error === undefined;

let kindFound;
export function storeKind() {
  const want = process.env.FERRIS_CREDENTIAL_STORE;
  if (want) return want;
  if (kindFound) return kindFound;
  if (process.platform === "darwin" && has("security")) return (kindFound = "keychain");
  if (process.platform === "linux" && has("secret-tool")) return (kindFound = "secret-tool");
  return (kindFound = "file");
}

export const storeLabel = (kind = storeKind()) =>
  ({ keychain: "macOS Keychain", "secret-tool": "system keyring (secret-tool)", file: `${path.join(configDir(), "credentials.json")}` })[kind] ?? kind;

// ---- file store
const credFile = () => path.join(configDir(), "credentials.json");

function readFileStore() {
  try {
    const d = JSON.parse(fs.readFileSync(credFile(), "utf8"));
    return d && typeof d === "object" ? d : {};
  } catch {
    return {};
  }
}

function writeFileStore(all) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const tmp = `${credFile()}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, credFile());
  fs.chmodSync(credFile(), 0o600);
}

// ---- public API: load / save / remove the credential for one API base
export function loadCredential(api) {
  const kind = storeKind();
  let raw = null;
  if (kind === "keychain") {
    const r = spawnSync("security", ["find-generic-password", "-s", SERVICE, "-a", api, "-w"], { encoding: "utf8" });
    raw = r.status === 0 ? r.stdout.trim() : null;
    // security prints the value as hex when it has non-ASCII bytes (an accented name in the email claim)
    if (raw && /^(?:[0-9a-f]{2})+$/i.test(raw)) raw = Buffer.from(raw, "hex").toString("utf8");
  } else if (kind === "secret-tool") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", api], { encoding: "utf8" });
    raw = r.status === 0 ? r.stdout.trim() : null;
  } else {
    return readFileStore()[api] ?? null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function saveCredential(api, cred) {
  const kind = storeKind();
  const json = JSON.stringify(cred);
  if (kind === "keychain") {
    const quoted = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;
    const cmd = `add-generic-password -U -a ${quoted(api)} -s ${SERVICE} -l ${quoted("Ferris CLI")} -w ${quoted(json)}\n`;
    if (Buffer.byteLength(cmd) > 4000) throw new Error("the sign-in is too large for the Keychain; set FERRIS_CREDENTIAL_STORE=file and sign in again");
    const r = spawnSync("security", ["-i"], { input: cmd, encoding: "utf8" });
    if (r.status !== 0 || /error/i.test(r.stderr ?? "")) throw new Error(`could not save to the Keychain: ${(r.stderr || "").trim()}`);
  } else if (kind === "secret-tool") {
    const r = spawnSync("secret-tool", ["store", "--label=Ferris CLI", "service", SERVICE, "account", api], { input: json, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`could not save to the keyring: ${(r.stderr || "").trim()} (FERRIS_CREDENTIAL_STORE=file keeps it in a 0600 file instead)`);
  } else {
    const all = readFileStore();
    all[api] = cred;
    writeFileStore(all);
  }
}

export function removeCredential(api) {
  const kind = storeKind();
  if (kind === "keychain") {
    return spawnSync("security", ["delete-generic-password", "-s", SERVICE, "-a", api], { stdio: "ignore" }).status === 0;
  }
  if (kind === "secret-tool") {
    return spawnSync("secret-tool", ["clear", "service", SERVICE, "account", api], { stdio: "ignore" }).status === 0;
  }
  const all = readFileStore();
  if (!(api in all)) return false;
  delete all[api];
  writeFileStore(all);
  return true;
}

// ---- non-secret config: the API the user signed in to last
export function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(configDir(), "config.json"), "utf8"));
  } catch {
    return {};
  }
}

export function writeConfig(patch) {
  fs.mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const next = { ...readConfig(), ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  fs.writeFileSync(path.join(configDir(), "config.json"), JSON.stringify(next, null, 1) + "\n");
  return next;
}
