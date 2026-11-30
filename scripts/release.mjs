import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { readPackages, resolveVersion, root, writePackageVersions } from "./package-versions.mjs";

const usage = "pnpm release [MAJOR.MINOR.PATCH] [--dry-run]";

function release() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`Usage: ${usage}`);
    return;
  }

  if (positionals.length > 1) {
    throw new Error(`Usage: ${usage}`);
  }

  const packages = readPackages();
  const version = resolveVersion(packages, positionals[0]);
  const dryRun = values["dry-run"];
  const runPnpm = (args) => execFileSync("pnpm", args, { cwd: root, stdio: "inherit" });

  const restore = writePackageVersions(packages, version);
  try {
    runPnpm(["build"]);
    runPnpm([
      ...packages.flatMap(({ name }) => ["--filter", name]),
      "--recursive", "publish", "--access", "public", "--no-git-checks", "--ignore-scripts",
      ...(dryRun ? ["--dry-run", "--force"] : []),
    ]);
  } finally {
    if (dryRun) restore();
  }
}

try {
  release();
} catch (error) {
  console.error(`release: ${error.message}`);
  process.exitCode = 1;
}
