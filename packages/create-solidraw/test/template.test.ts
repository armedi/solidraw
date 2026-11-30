import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../../..");

function readJson(rel: string): Record<string, any> {
  return JSON.parse(readFileSync(path.join(root, rel), "utf8")) as Record<string, any>;
}

/**
 * The template is the thing a scaffolded project inherits, and the initializer
 * only fills in `name`, `solidraw`, and `@solidraw-page-id`. Everything else
 * must stay in step with the packages it describes, or a new project starts
 * with a different solid-js range or tsconfig than the reference project.
 */
describe("template parity", () => {
  const template = readJson("packages/create-solidraw/template/package.json");
  const cli = readJson("packages/solidraw/package.json");

  it("pins solid-js to the CLI's peer range", () => {
    expect(template.dependencies?.["solid-js"]).toBe(cli.peerDependencies?.["solid-js"]);
  });

  it("pins typescript to the CLI's dev range", () => {
    expect(template.devDependencies?.typescript).toBe(cli.devDependencies?.typescript);
  });

  it("carries no solidraw dependency; the initializer stamps it", () => {
    expect(template.devDependencies?.solidraw).toBeUndefined();
    expect(template.dependencies?.solidraw).toBeUndefined();
  });

  it("matches the reference example's tsconfig", () => {
    expect(readFileSync(path.join(root, "packages/create-solidraw/template/tsconfig.json"), "utf8")).toBe(
      readFileSync(path.join(root, "examples/basic/tsconfig.json"), "utf8"),
    );
  });

  it("ships the package.json, tsconfig, env reference, and a page", () => {
    for (const file of ["package.json", "tsconfig.json", "solidraw-env.d.ts", "pages/index.tsx", "_gitignore"]) {
      expect(readFileSync(path.join(root, "packages/create-solidraw/template", file), "utf8").length).toBeGreaterThan(0);
    }
  });
});

describe("create-solidraw package", () => {
  const pkg = readJson("packages/create-solidraw/package.json");

  it("has zero runtime dependencies and no peer dependencies", () => {
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();
  });

  it("ships bin, dist, and template", () => {
    expect(pkg.files).toEqual(["bin", "dist", "template"]);
  });

  it("keeps its build tooling in devDependencies", () => {
    for (const name of ["@clack/prompts", "esbuild", "@types/node", "typescript"]) {
      expect(pkg.devDependencies?.[name], name).toBeTruthy();
    }
  });

  it("states the Node floor and a real description", () => {
    expect(pkg.engines?.node).toBe(">=22.12.0");
    expect(pkg.description).not.toMatch(/placeholder/i);
  });
});
