import { parseArgs } from "node:util";
import { readPackages, resolveVersion, writePackageVersions } from "./package-versions.mjs";

const usage = "pnpm bump <major|minor|patch>";
const bumpLevels = ["major", "minor", "patch"];

function bump() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log(`Usage: ${usage}`);
    return;
  }

  const bumpIndex = bumpLevels.indexOf(positionals[0]);
  if (positionals.length !== 1 || bumpIndex === -1) {
    throw new Error(`Usage: ${usage}`);
  }

  const packages = readPackages();
  const currentVersion = resolveVersion(packages);
  const parts = currentVersion.split(".");
  parts[bumpIndex] = String(BigInt(parts[bumpIndex]) + 1n);
  parts.fill("0", bumpIndex + 1);
  const version = parts.join(".");
  writePackageVersions(packages, version);
  console.log(`${currentVersion} → ${version}`);
}

try {
  bump();
} catch (error) {
  console.error(`bump: ${error.message}`);
  process.exitCode = 1;
}
