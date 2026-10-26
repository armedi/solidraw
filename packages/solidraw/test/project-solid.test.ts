import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { missingSolidMessage, resolveProjectSolid } from "../src/project-solid.ts";

describe("resolveProjectSolid", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("resolves solid-js from the project directory", () => {
    const root = path.resolve("examples/basic");
    const resolved = resolveProjectSolid(root);
    expect(resolved).toBe(path.join(root, "node_modules", "solid-js"));
    const fromNode = path.dirname(createRequire(path.join(root, "package.json")).resolve("solid-js/package.json"));
    expect(realpathSync(resolved)).toBe(realpathSync(fromNode));
    expect(JSON.parse(readFileSync(path.join(resolved, "package.json"), "utf8")).name).toBe("solid-js");
  });

  it("errors clearly when the project has no solid-js", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "solidraw-no-solid-"));
    dirs.push(dir);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "empty", private: true }));
    mkdirSync(path.join(dir, "node_modules"));
    expect(() => resolveProjectSolid(dir)).toThrow(missingSolidMessage(dir));
    expect(missingSolidMessage(dir)).toContain("npm install solid-js");
  });

  it("errors when the path is not a directory", () => {
    expect(() => resolveProjectSolid(path.join(tmpdir(), "solidraw-missing-dir"))).toThrow(/not a directory/);
  });
});
