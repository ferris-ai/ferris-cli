#!/usr/bin/env node
import { main } from "../src/cli.js";

// a reader that stops early (ferris changes | head) closes the pipe: stop quietly instead of crashing on the next write
process.stdout.on("error", (e) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (err) => {
    if (err && String(err.code).startsWith("ERR_PARSE_ARGS")) {
      process.stderr.write(`ferris: ${err.message} · run ferris --help\n`);
      process.exitCode = 1;
    } else if (err && err.name === "CliError") {
      // on a terminal the spinner already showed it as a ✗ line; scripts and agents still get it on stderr
      if (!(err.shown && process.stdout.isTTY)) process.stderr.write(`ferris: ${err.message}\n`);
      process.exitCode = err.code ?? 1;
    } else {
      process.stderr.write(`ferris: ${err && err.stack ? err.stack : err}\n`);
      process.exitCode = 1;
    }
  },
);
