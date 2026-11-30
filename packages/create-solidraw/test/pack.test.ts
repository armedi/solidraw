import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The published package declares no runtime dependencies, so the only way to
 * prove it works is to run the tarball with no `node_modules` anywhere above
 * it. `pnpm pack` honours `files` and would hide a missing `dist/` or
 * `template/` entry, which a plain run from the source tree would not.
 */
const root = path.resolve(import.meta.dirname, "../../..");
const pkgDir = path.join(root, "packages/create-solidraw");

// The smoke test shells out to `tar`; skip where it is not guaranteed.
const describePack = process.platform === "win32" ? describe.skip : describe;

let work: string;
let packageDir: string;
let version: string;
let tarball: string;

function run(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [path.join(packageDir, "bin/create-solidraw.js"), ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failed.status ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

beforeAll(() => {
  version = (JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as { version: string }).version;

  // Build here rather than relying on prepack: the pack below runs with
  // --config.ignore-scripts so the tarball reflects exactly what a release
  // build produced.
  execFileSync(process.execPath, ["build.mjs"], { cwd: pkgDir, stdio: "inherit" });

  work = mkdtempSync(path.join(tmpdir(), "create-solidraw-pack-"));
  const packDest = path.join(work, "pack");
  mkdirSync(packDest, { recursive: true });
  execFileSync(
    "pnpm",
    ["pack", "--config.ignore-scripts=true", "--pack-destination", packDest],
    { cwd: pkgDir, stdio: "inherit" },
  );
  tarball = path.join(packDest, `create-solidraw-${version}.tgz`);
  if (!existsSync(tarball)) throw new Error(`pack did not produce ${tarball}`);

  const extracted = path.join(work, "extracted");
  mkdirSync(extracted, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "-C", extracted], { stdio: "inherit" });
  packageDir = path.join(extracted, "package");

  // A stray node_modules next to the tarball would mask a missing bundle.
  expect(existsSync(path.join(work, "node_modules")), work).toBe(false);
  expect(existsSync(path.join(packageDir, "node_modules")), packageDir).toBe(false);
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

describePack("packed create-solidraw", () => {
  it("ships exactly bin, dist, template, README, and LICENSE", () => {
    expect(readdirSync(packageDir).sort()).toEqual(["LICENSE", "README.md", "bin", "dist", "package.json", "template"]);
    expect(readdirSync(path.join(packageDir, "template")).sort()).toEqual([
      "_gitignore",
      "package.json",
      "pages",
      "solidraw-env.d.ts",
      "tsconfig.json",
    ]);
  });

  it("prints the version for --version, -v, and -V", () => {
    for (const flag of ["--version", "-v", "-V"]) {
      const result = run([flag], work);
      expect(result.code, flag).toBe(0);
      expect(result.stdout, flag).toBe(`${version}\n`);
      expect(result.stderr, flag).toBe("");
    }
  });

  it("prints help to stdout with no agent nudge", () => {
    const result = run(["--help"], work);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: create-solidraw [dir] [options]");
    expect(result.stdout).toContain("-v, --version");
    expect(result.stdout).not.toContain("npx solidraw skill");
    expect(result.stderr).toBe("");
  });

  it("scaffolds non-interactively with no installed dependencies", () => {
    const target = path.join(work, "scaffold-check");
    rmSync(target, { recursive: true, force: true });

    const result = run(["scaffold-check", "--no-interactive", "--no-immediate"], work);
    expect(result.code, result.stderr).toBe(0);

    const scaffolded = JSON.parse(readFileSync(path.join(target, "package.json"), "utf8")) as {
      name: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(scaffolded.name).toBe("scaffold-check");
    expect(scaffolded.dependencies["solid-js"]).toBe("^2.0.3");
    expect(scaffolded.devDependencies.solidraw).toBe(`^${version}`);
    expect(scaffolded.devDependencies.typescript).toBe("^5.9.3");
    expect(readFileSync(path.join(target, "pages/index.tsx"), "utf8")).toMatch(
      /^\/\*\* @solidraw-page-id solidraw-[0-9a-f]{16} \*\/\n/,
    );
  });

  it("rejects an unknown flag with a non-zero exit and a clear message", () => {
    const result = run(["--nope"], work);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown option '--nope'");
  });

  it("exits non-zero on cancel, not zero", () => {
    const target = path.join(work, "cancelled-dir");
    mkdirSync(target, { recursive: true });
    // A non-empty target with --no-overwrite is the non-prompting cancel path;
    // it must fail so `create … && cd …` stops.
    writeFileSync(path.join(target, "keep.txt"), "keep");
    const result = run(["cancelled-dir", "--no-overwrite", "--no-interactive", "--no-immediate"], work);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("create-solidraw:");
    expect(readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("keep");
  });
});
