import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExportArgs } from "../src/args.ts";
import { DEFAULT_EXPORT_TIMEOUT_MS, exportJobFromArgs, exportTimeoutMs } from "../src/export-job.ts";

function args(overrides: Partial<ExportArgs> = {}): ExportArgs {
  return {
    command: "export",
    dir: ".",
    pages: [],
    elements: [],
    split: "page",
    format: "png",
    transparent: false,
    padding: 32,
    scale: 1,
    dark: false,
    ...overrides,
  };
}

describe("exportJobFromArgs", () => {
  it("resolves dir and -o against the client's cwd and keeps everything else as ExportArgs", () => {
    const job = exportJobFromArgs(
      args({
        dir: "projects/app",
        pages: ["home", "about"],
        elements: ["home#header"],
        split: "element",
        format: "svg",
        output: "exports/out",
        name: "shot",
        transparent: true,
        padding: 0,
        scale: 2,
        dark: true,
      }),
      "/work",
      {},
    );

    expect(job).toEqual({
      root: "/work/projects/app",
      pages: ["home", "about"],
      elements: ["home#header"],
      split: "element",
      format: "svg",
      name: "shot",
      transparent: true,
      padding: 0,
      scale: 2,
      dark: true,
      output: "/work/exports/out",
      outputBase: tmpdir(),
      timeoutMs: DEFAULT_EXPORT_TIMEOUT_MS,
    });
  });

  it("keeps absolute paths and leaves an omitted -o undefined", () => {
    const job = exportJobFromArgs(args({ dir: "/abs/app", output: "/abs/out" }), "/work", {});
    expect(job.root).toBe("/abs/app");
    expect(job.output).toBe("/abs/out");

    const defaulted = exportJobFromArgs(args(), "/work", {});
    expect(defaulted.root).toBe("/work");
    expect(defaulted.output).toBeUndefined();
    expect(defaulted.outputBase).toBe(tmpdir());
  });

  it("copies the selector arrays instead of aliasing argv", () => {
    const pages = ["home"];
    const elements = ["header"];
    const job = exportJobFromArgs(args({ pages, elements }), "/work", {});
    expect(job.pages).toEqual(pages);
    expect(job.elements).toEqual(elements);
    expect(job.pages).not.toBe(pages);
    expect(job.elements).not.toBe(elements);
  });

  it("reads SOLIDRAW_EXPORT_TIMEOUT_MS with the CLI's validation and message", () => {
    expect(exportJobFromArgs(args(), "/work", {}).timeoutMs).toBe(60_000);
    expect(exportJobFromArgs(args(), "/work", { SOLIDRAW_EXPORT_TIMEOUT_MS: "" }).timeoutMs).toBe(60_000);
    expect(exportJobFromArgs(args(), "/work", { SOLIDRAW_EXPORT_TIMEOUT_MS: "   " }).timeoutMs).toBe(60_000);
    expect(exportJobFromArgs(args(), "/work", { SOLIDRAW_EXPORT_TIMEOUT_MS: "1500" }).timeoutMs).toBe(1500);

    for (const raw of ["0", "-5", "abc", "Infinity", "NaN"]) {
      expect(() => exportTimeoutMs({ SOLIDRAW_EXPORT_TIMEOUT_MS: raw })).toThrow(
        `solidraw: SOLIDRAW_EXPORT_TIMEOUT_MS must be a positive number, got ${JSON.stringify(raw)}`,
      );
    }
  });

  it("is a light module: its value imports are Node builtins only", () => {
    const source = readFileSync(new URL("../src/export-job.ts", import.meta.url), "utf8");
    expect(source).toMatch(/^import type \{ ExportArgs \}/m);
    const withoutTypeImports = source.replace(/^import\s+type\b[^;]*;/gm, "");
    const specifiers = [...withoutTypeImports.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
    expect(specifiers).toEqual(["node:os", "node:path"]);
    expect(withoutTypeImports).not.toMatch(/\bimport\s*\(/);
  });
});
