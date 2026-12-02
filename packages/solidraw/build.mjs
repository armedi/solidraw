import { execSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, "../vite-plugin-solidraw");

const JSX_HEADER = `/**
 * SoliDraw JSX tags (\`rect\`, \`text\`, \`frame\`, …).
 *
 * Optional types for a project whose runtime dependency is \`solid-js\`; props
 * are derived from \`@tldraw/tlschema\` so consumers also need that package.
 * Install \`solidraw\` as a devDependency and add:
 *
 *   /// <reference types="solidraw/jsx" />
 *
 * Generated from vite-plugin-solidraw/jsx.d.ts. Do not edit by hand.
 */
`;

execSync("node build.mjs", { cwd: pluginDir, stdio: "inherit" });

// tsc does not prune outputs for deleted sources, so a removed module (e.g. the
// old init.js) would stay in dist/ and get packed.
rmSync(path.join(here, "dist"), { recursive: true, force: true });

const pluginJsx = readFileSync(path.join(pluginDir, "jsx.d.ts"), "utf8");
const body = pluginJsx.replace(/\/\*[\s\S]*?\*\/\s*/, "");
writeFileSync(path.join(here, "jsx.d.ts"), JSX_HEADER + body);

execSync("tsc -p tsconfig.json", { cwd: here, stdio: "inherit" });
console.log("built packages/solidraw");
