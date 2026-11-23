/**
 * Harness for the export-mode plugin boundary.
 *
 * The repo root has no direct `vite` dependency, and importing plugin SOURCE
 * makes `distDir()` resolve beside the source, so both `vite` and the plugin
 * are resolved from `packages/solidraw` (the CLI's view) and the BUILT plugin
 * bundle is loaded. The server mirrors the CLI lifecycle: Vite in
 * middlewareMode with HMR off behind a `node:http` server on 127.0.0.1:0.
 */
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const EXAMPLE = path.join(REPO, "examples/basic");
const PLUGIN_DIST = path.join(REPO, "packages/vite-plugin-solidraw/dist/index.js");

const requireFromCli = createRequire(path.join(REPO, "packages/solidraw/package.json"));

export type ExportServerHandle = {
  url: string;
  close(): Promise<void>;
};

/** Start the export-mode server for `root`; the caller owns `root`. */
export async function startExportServer(root: string): Promise<ExportServerHandle> {
  // Vite is resolved the way the CLI resolves it, not through the repo root.
  const vite = await import(pathToFileURL(requireFromCli.resolve("vite")).href);
  const { default: solidraw } = await import(pathToFileURL(PLUGIN_DIST).href);
  const cacheDir = mkdtempSync(path.join(tmpdir(), "solidraw-export-vite-"));
  const server = await vite.createServer({
    configFile: false,
    root,
    cacheDir,
    appType: "custom",
    clearScreen: false,
    logLevel: "error",
    resolve: { dedupe: ["solid-js"] },
    server: { middlewareMode: true, hmr: false },
    plugins: [solidraw({ mode: "export" })],
  });
  // Middleware mode never calls `environment.listen()`, which is what runs the
  // dependency scan; finish it now so a quick close cannot race the esbuild
  // scanner against a closed plugin container.
  const optimizer = server.environments.client.depsOptimizer;
  await optimizer?.init();
  await optimizer?.scanProcessing;
  const http = createHttpServer((req, res) => {
    server.middlewares(req, res, () => {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Not found");
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

export type ExportProjectOptions = {
  /** Page slugs whose `@solidraw-page-id` comment is removed before the server starts. */
  stripPageIds?: string[];
  /** Extra page modules (path below `pages/`, e.g. `throw.tsx`, and their source). */
  extraPages?: Record<string, string>;
};

/** Copy `examples/basic` into a temp dir; `node_modules` is linked, never copied. */
export function createExportProject(options: ExportProjectOptions = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-project-"));
  cpSync(EXAMPLE, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules"),
  });
  symlinkSync(path.join(EXAMPLE, "node_modules"), path.join(dir, "node_modules"), "dir");
  for (const slug of options.stripPageIds ?? []) {
    const file = path.join(dir, "pages", `${slug}.tsx`);
    const source = readFileSync(file, "utf8").replace(/\/\*\*\s*@solidraw-page-id\s+\S+\s*\*\/\r?\n/, "");
    writeFileSync(file, source);
  }
  for (const [rel, source] of Object.entries(options.extraPages ?? {})) {
    const file = path.join(dir, "pages", rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return dir;
}

export function removeExportProject(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export type FileSnapshot = Map<string, string>;

/** Every file below `dir` (skipping node_modules), keyed by relative path, valued as base64 bytes. */
export function snapshotProject(dir: string): FileSnapshot {
  const out: FileSnapshot = new Map();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) out.set(path.relative(dir, abs), readFileSync(abs).toString("base64"));
    }
  };
  walk(dir);
  return out;
}

/** Human-readable differences between two snapshots: added, removed, changed. */
export function diffProject(before: FileSnapshot, after: FileSnapshot): string[] {
  const diffs: string[] = [];
  for (const [file, hash] of before) {
    const next = after.get(file);
    if (next === undefined) diffs.push(`removed: ${file}`);
    else if (next !== hash) diffs.push(`changed: ${file}`);
  }
  for (const file of after.keys()) {
    if (!before.has(file)) diffs.push(`added: ${file}`);
  }
  return diffs;
}

export function exportPageUrl(server: ExportServerHandle, modulePath: string): string {
  return `${server.url}/__solidraw/export?page=${encodeURIComponent(modulePath)}`;
}
