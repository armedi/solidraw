import { readFileSync } from "node:fs";

/**
 * The package version. `../package.json` resolves from `src/manifest.ts` in
 * tests and from the bundled `dist/index.js` in the published package, the
 * same way it does for the solidraw CLI.
 */
export function createSolidrawVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version?: unknown;
  };
  if (typeof pkg.version !== "string" || pkg.version === "") {
    throw new Error("create-solidraw: could not read the version from package.json");
  }
  return pkg.version;
}
