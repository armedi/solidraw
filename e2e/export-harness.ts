/**
 * Harness for the export-mode plugin boundary.
 *
 * The server is the CLI's own implementation: the harness imports the built
 * `packages/solidraw/dist/export-server.js`, so this spec exercises the same
 * middlewareMode + CLI-owned `node:http` lifecycle as `solidraw export`
 * (middlewareMode, HMR off, `127.0.0.1:0`, real port from `address()`).
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeViteCacheDir } from "./tmp-cache.ts";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const EXAMPLE = path.join(REPO, "examples/basic");
const CLI_EXPORT_SERVER = path.join(REPO, "packages/solidraw/dist/export-server.js");

type StartExportServer = (
  dir: string,
  options?: { logLevel?: "info" | "warn" | "error" | "silent" },
) => Promise<{ url: string; close(): Promise<void> }>;

export type ExportServerHandle = {
  url: string;
  close(): Promise<void>;
};

/** Start the export-mode server for `root`; the caller owns `root`. */
export async function startExportServer(root: string): Promise<ExportServerHandle> {
  const { startExportServer: start } = (await import(pathToFileURL(CLI_EXPORT_SERVER).href)) as {
    startExportServer: StartExportServer;
  };
  const server = await start(root, { logLevel: "error" });
  return { url: server.url, close: () => server.close() };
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
  removeViteCacheDir(dir);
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
