// ferris upload: send files to the linked project's documents, as you. Ferris reads each one as it would a file
// added in the app's Library. A document with the same name is refused: replacing one happens in the app.
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { CliError } from "../paths.js";
import { line, ok, spin, ui, warn } from "../ui.js";
import { rest } from "./client.js";
import { needSignIn } from "./commands.js";
import { readLink } from "./workspace.js";
import { projectFor } from "./task.js";
import { cmd, printJson, printNext, step } from "./next.js";

export const UPLOAD_HELP = `ferris upload <FILE>... [--project NAME] [--json]
  Send files to the project's documents, as you, like adding them in the app's Library. Ferris reads each one and
  updates the project from it. A file with the same name as a document Ferris has is not sent: replace it in the app.`;

export async function runUpload(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { project: { type: "string" }, json: { type: "boolean" }, api: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || !positionals.length) return line(UPLOAD_HELP), values.help ? 0 : 1;
  const files = positionals.map((p) => {
    const file = path.resolve(p);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) throw new CliError(`${p} does not exist`);
    if (!stat.isFile()) throw new CliError(`${p} is not a file`);
    if (stat.size > 20 * 1024 * 1024) throw new CliError(`${p} is larger than 20 MB, the most Ferris takes`);
    return file;
  });
  const { api } = needSignIn(values.api ?? readLink()?.api);
  const project = await projectFor(api, values.project);
  const sent = [];
  const refused = [];
  let failed = 0; // refusals other than a name Ferris already has
  let stopped = null;
  for (const [i, file] of files.entries()) {
    const name = path.basename(file);
    // a name Ferris already has comes back as an answer, not an error, so the spinner doesn't show it as a failure
    const send = async () => {
      const form = new FormData();
      form.append("project_id", project.id);
      // Node 20+ streams the file from disk; Node 18 reads it into memory
      form.append("file", fs.openAsBlob ? await fs.openAsBlob(file) : new Blob([fs.readFileSync(file)]), name);
      try {
        return { doc: await rest(api, "/documents", { method: "POST", body: form, timeoutMs: 10 * 60 * 1000 }) };
      } catch (e) {
        if (/already exists/i.test(e.message)) return { exists: true };
        if (e.status === 401 || e.status === 403 || !e.status) throw e; // sign-in, access or network: stop here
        return { failed: e.message };
      }
    };
    let r;
    try {
      r = values.json ? await send() : await spin(`Uploading ${name}${files.length > 1 ? ` (${i + 1}/${files.length})` : ""}`, send, { done: null });
    } catch (e) {
      // sign-in, access or network: the rest would fail the same way, so stop and say what went
      stopped = { file: name, reason: e.message, not_sent: files.slice(i).map((f) => path.basename(f)) };
      if (!values.json && files.length > i + 1) warn(`Stopped: ${files.length - i - 1} more not sent`);
      break;
    }
    if (r.failed) {
      // the rest still go, and the summary says which ones didn't
      refused.push({ file: name, reason: r.failed });
      failed += 1;
      if (!values.json) warn(`${name} not sent: ${r.failed}`);
    } else if (r.exists) {
      refused.push({ file: name, reason: "Ferris already has a document with that name; replace or rename it in the app" });
      if (!values.json) warn(`${name} not sent: Ferris already has a document with that name. Replace or rename it in the app.`);
    } else {
      sent.push({ file: name, document: r.doc ?? null });
      if (!values.json) ok(`Sent ${name} to ${project.name}`);
    }
  }
  const next = [
    sent.length ? step(cmd("changes", "--since", "1d"), "what Ferris changed in the plan after reading them") : null,
    sent.length ? step(cmd("search", '"..."'), "ask what the project now knows") : null,
  ];
  if (values.json) {
    printJson({ project, sent, refused, ...(stopped ? { stopped } : {}) }, next);
    return stopped || failed || (refused.length && !sent.length) ? 1 : 0;
  }
  if (sent.length) line(`  ${ui.dim("Ferris reads them in the background; changes show up in a few minutes.")}`);
  line("");
  printNext(next);
  return stopped || failed || (refused.length && !sent.length) ? 1 : 0;
}
