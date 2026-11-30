#!/usr/bin/env node
import { writeSync } from "node:fs";
import { runCli } from "../dist/index.js";

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    const message = `${err instanceof Error ? err.message : String(err)}\n`;
    try {
      writeSync(2, message);
    } catch {
      /* stderr is gone; exit code still matters */
    }
    process.exit(1);
  },
);
