/**
 * A plain-JSON description of one `solidraw export` run.
 *
 * Deliberately light: this module imports only Node builtins, so a client of a
 * warm export daemon can turn argv into a job without loading Vite, the
 * plugin, or Playwright. The engine that executes the job lives in
 * `export-engine.ts` and stays on the server side.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExportArgs } from "./args.js";

/** Per-page browser deadline: today's one-shot default. */
export const DEFAULT_EXPORT_TIMEOUT_MS = 60_000;

export type ExportJob = {
  /** Absolute project root. */
  root: string;
  pages: string[];
  elements: string[];
  split: "page" | "element";
  format: "png" | "svg";
  name?: string;
  transparent: boolean;
  padding: number;
  scale: number;
  dark: boolean;
  /** Absolute output directory, or undefined for a unique directory below `outputBase`. */
  output: string | undefined;
  /** Base for the default `solidraw-export/run-*` directory: the client's temp dir. */
  outputBase: string;
  /** Per-page browser deadline in milliseconds. */
  timeoutMs: number;
};

/** `SOLIDRAW_EXPORT_TIMEOUT_MS`, with the CLI's validation and message. */
export function exportTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SOLIDRAW_EXPORT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_EXPORT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`solidraw: SOLIDRAW_EXPORT_TIMEOUT_MS must be a positive number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Resolve paths against the client's working directory once, so the engine
 * never depends on the process that eventually runs the job.
 */
export function exportJobFromArgs(args: ExportArgs, cwd = process.cwd(), env = process.env): ExportJob {
  return {
    root: path.resolve(cwd, args.dir),
    pages: [...args.pages],
    elements: [...args.elements],
    split: args.split,
    format: args.format,
    name: args.name,
    transparent: args.transparent,
    padding: args.padding,
    scale: args.scale,
    dark: args.dark,
    output: args.output === undefined ? undefined : path.resolve(cwd, args.output),
    outputBase: tmpdir(),
    timeoutMs: exportTimeoutMs(env),
  };
}
