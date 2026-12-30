#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { constants } = require("node:os");
const path = require("node:path");

const platformPackages = {
  "linux-x64": "solidraw-linux-x64",
  "linux-arm64": "solidraw-linux-arm64",
  "darwin-x64": "solidraw-darwin-x64",
  "darwin-arm64": "solidraw-darwin-arm64",
  "win32-x64": "solidraw-win32-x64",
};

const key = `${process.platform}-${process.arch}`;
const packageName = platformPackages[key];

if (!packageName) {
  console.error(`solidraw: unsupported platform ${key}`);
  process.exit(1);
}

let packageRoot;
try {
  packageRoot = path.dirname(require.resolve(`${packageName}/package.json`));
} catch {
  console.error(
    `solidraw: platform package ${packageName} is not installed; reinstall solidraw`
  );
  process.exit(1);
}

const binary = path.join(
  packageRoot,
  "bin",
  process.platform === "win32" ? "solidraw.exe" : "solidraw"
);

if (!existsSync(binary)) {
  console.error(`solidraw: expected binary is missing at ${binary}`);
  process.exit(1);
}

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("error", (error) => {
  console.error(`solidraw: cannot launch ${binary}: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    // Our own forwarding handlers would swallow the signal and leave exit code 0.
    process.exitCode = 128 + (constants.signals[signal] ?? 0);
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  } else {
    process.exit(code === null ? 1 : code);
  }
});
