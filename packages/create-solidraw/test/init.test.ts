import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatTargetDir,
  installCommand,
  isEmptyDir,
  isValidPackageName,
  pkgFromUserAgent,
  runCommand,
  runInit,
  toValidPackageName,
} from "../src/init.ts";

const cliPkg = JSON.parse(readFileSync(path.resolve("packages/create-solidraw/package.json"), "utf8")) as {
  version: string;
};

const dirs: string[] = [];

function tempDir(): string {
  // Resolve symlinks (macOS /var -> /private/var) so paths match the child's $PWD.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "create-solidraw-")));
  dirs.push(dir);
  return dir;
}

function captureStdout(): () => string {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);
  return () => stripVTControlCharacters(chunks.join(""));
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else files.push(path.relative(root, abs).split(path.sep).join("/"));
    }
  };
  walk(root);
  return files.sort();
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
  vi.restoreAllMocks();
});

describe("scaffolding", () => {
  it("writes exactly the template files with the CLI manifest filled in", async () => {
    const cwd = tempDir();
    captureStdout();

    await runInit({ dir: "my-app" }, { cwd, stdinIsTTY: false });

    const root = path.join(cwd, "my-app");
    expect(listFiles(root)).toEqual([
      ".gitignore",
      "package.json",
      "pages/index.tsx",
      "solidraw-env.d.ts",
      "tsconfig.json",
    ]);

    const pkg = readJson(path.join(root, "package.json"));
    expect(pkg).toEqual({
      name: "my-app",
      private: true,
      version: "0.0.0",
      type: "module",
      scripts: {
        dev: "solidraw open",
        export: "solidraw export",
        typecheck: "tsc --noEmit",
      },
      dependencies: { "solid-js": "^2.0.3" },
      devDependencies: { solidraw: `^${cliPkg.version}`, typescript: "^7.0.2" },
    });
    expect(Object.keys(pkg)).toEqual([
      "name",
      "private",
      "version",
      "type",
      "scripts",
      "dependencies",
      "devDependencies",
    ]);

    expect(readFileSync(path.join(root, "tsconfig.json"), "utf8")).toBe(
      readFileSync(path.resolve("examples/basic/tsconfig.json"), "utf8"),
    );
    expect(readFileSync(path.join(root, "solidraw-env.d.ts"), "utf8")).toBe('/// <reference types="solidraw/jsx" />\n');
    expect(readFileSync(path.join(root, ".gitignore"), "utf8")).toBe("node_modules\n");

    const page = readFileSync(path.join(root, "pages/index.tsx"), "utf8");
    expect(page).toMatch(/^\/\*\* @solidraw-page-id solidraw-[0-9a-f]{16} \*\/\n/);
    const templateBody = readFileSync(path.resolve("packages/create-solidraw/template/pages/index.tsx"), "utf8");
    expect(page.slice(page.indexOf("\n") + 1)).toBe(templateBody);
  });

  it("opens the clack rail with `create-solidraw` before the outro", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit({ dir: "my-app" }, { cwd, stdinIsTTY: false });

    const text = output();
    const intro = text.indexOf("create-solidraw");
    expect(intro).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Done. Now run:")).toBeGreaterThan(intro);
  });

  it("mints a different page id for every scaffold", async () => {
    const cwd = tempDir();
    captureStdout();

    await runInit({ dir: "first" }, { cwd, stdinIsTTY: false });
    await runInit({ dir: "second" }, { cwd, stdinIsTTY: false });

    const idOf = (dir: string) => {
      const page = readFileSync(path.join(cwd, dir, "pages/index.tsx"), "utf8");
      return page.match(/@solidraw-page-id (\S+)/)?.[1];
    };
    expect(idOf("first")).toMatch(/^solidraw-[0-9a-f]{16}$/);
    expect(idOf("second")).toMatch(/^solidraw-[0-9a-f]{16}$/);
    expect(idOf("first")).not.toBe(idOf("second"));
  });

  it("scaffolds .solidraw with a distinct package name when no directory is given", async () => {
    const cwd = tempDir();
    captureStdout();

    await runInit({}, { cwd, stdinIsTTY: false });

    const root = path.join(cwd, ".solidraw");
    expect(readJson(path.join(root, "package.json")).name).toBe("solidraw-canvas");
    expect(listFiles(root)).toContain("pages/index.tsx");
  });

  it("trims the target directory and prints the relative path in the next steps", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit({ dir: "  nested/my-app//  " }, { cwd, stdinIsTTY: false });

    expect(listFiles(path.join(cwd, "nested/my-app"))).toContain("package.json");
    expect(output()).toContain("cd nested/my-app");
  });

  it("derives a package name and quotes a target with spaces", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit({ dir: "My Drawing" }, { cwd, stdinIsTTY: false });

    expect(readJson(path.join(cwd, "My Drawing", "package.json")).name).toBe("my-drawing");
    expect(output()).toContain('cd "My Drawing"');
  });

  it("scaffolds into the current directory without printing a cd", async () => {
    const cwd = path.join(tempDir(), "Cool App");
    mkdirSync(cwd, { recursive: true });
    const output = captureStdout();

    await runInit({ dir: "." }, { cwd, stdinIsTTY: false });

    expect(readJson(path.join(cwd, "package.json")).name).toBe("cool-app");
    expect(listFiles(cwd)).toContain("pages/index.tsx");
    expect(output()).not.toContain("cd ");
  });

  it("treats a directory with only .git as empty and keeps it", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "my-app");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    captureStdout();

    await runInit({ dir: "my-app" }, { cwd, stdinIsTTY: false });

    expect(readFileSync(path.join(root, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readJson(path.join(root, "package.json")).name).toBe("my-app");
  });
});

describe("--scratch", () => {
  it("scaffolds the fixed scratchpad and names it solidraw-scratchpad", async () => {
    const cwd = tempDir();
    const home = tempDir();
    captureStdout();

    await runInit({ scratch: true }, { cwd, homedir: home, stdinIsTTY: false });

    const root = path.join(home, ".solidraw", "scratchpad");
    expect(listFiles(root)).toEqual([
      ".gitignore",
      "package.json",
      "pages/index.tsx",
      "solidraw-env.d.ts",
      "tsconfig.json",
    ]);
    expect(readJson(path.join(root, "package.json")).name).toBe("solidraw-scratchpad");
    expect(existsSync(path.join(cwd, ".solidraw"))).toBe(false);
  });

  it("shows the tilde path and how to install and open it", async () => {
    const cwd = tempDir();
    const home = tempDir();
    const output = captureStdout();

    await runInit({ scratch: true }, { cwd, homedir: home, stdinIsTTY: false, env: {} });

    const text = output();
    expect(text).toContain("cd ~/.solidraw/scratchpad");
    expect(text).toContain("npm install");
    expect(text).toContain("npx solidraw open --scratch");
    expect(text).not.toContain(path.relative(cwd, path.join(home, ".solidraw", "scratchpad")));
  });

  it("follows the detected package manager for the scratchpad hints", async () => {
    const cwd = tempDir();
    const home = tempDir();
    const output = captureStdout();

    await runInit(
      { scratch: true },
      {
        cwd,
        homedir: home,
        stdinIsTTY: false,
        env: { npm_config_user_agent: "pnpm/10.33.4 npm/? node/v22.0.0 linux x64" },
      },
    );

    expect(output()).toContain("pnpm install");
    expect(output()).toContain("pnpm dev");
  });

  it("keeps the overwrite prompt for a non-empty scratchpad and --overwrite clears it", async () => {
    const cwd = tempDir();
    const home = tempDir();
    const root = path.join(home, ".solidraw", "scratchpad");
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(root, "stale.txt"), "stale");
    captureStdout();

    await expect(runInit({ scratch: true }, { cwd, homedir: home, stdinIsTTY: false })).rejects.toThrow(
      /not empty/,
    );
    expect(readFileSync(path.join(root, "stale.txt"), "utf8")).toBe("stale");

    await runInit({ scratch: true, overwrite: true }, { cwd, homedir: home, stdinIsTTY: false });

    expect(existsSync(path.join(root, "stale.txt"))).toBe(false);
    expect(readFileSync(path.join(root, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readJson(path.join(root, "package.json")).name).toBe("solidraw-scratchpad");
  });
});

describe("existing targets", () => {
  it("refuses a non-empty directory without a flag and writes nothing", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "taken");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "keep.txt"), "keep");
    captureStdout();

    await expect(runInit({ dir: "taken" }, { cwd, stdinIsTTY: false })).rejects.toThrow(
      /create-solidraw: target directory "taken" is not empty/,
    );
    await expect(runInit({ dir: "taken" }, { cwd, stdinIsTTY: false })).rejects.toThrow(
      /--overwrite/,
    );

    expect(readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("keep");
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
  });

  it("refuses --no-overwrite even when interactive, without prompting", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "taken");
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "keep.txt"), "keep");

    await expect(
      runInit({ dir: "taken", overwrite: false, interactive: true }, { cwd }),
    ).rejects.toThrow(/not empty/);

    expect(readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("keep");
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
  });

  it("removes stale files for --overwrite but keeps .git", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "taken");
    mkdirSync(path.join(root, "sub"), { recursive: true });
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, "stale.txt"), "stale");
    writeFileSync(path.join(root, "sub/x.txt"), "x");
    writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    captureStdout();

    await runInit({ dir: "taken", overwrite: true }, { cwd, stdinIsTTY: false });

    expect(existsSync(path.join(root, "stale.txt"))).toBe(false);
    expect(existsSync(path.join(root, "sub"))).toBe(false);
    expect(readFileSync(path.join(root, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(listFiles(root)).toEqual([
      ".git/HEAD",
      ".gitignore",
      "package.json",
      "pages/index.tsx",
      "solidraw-env.d.ts",
      "tsconfig.json",
    ]);
  });

  it("refuses a target that exists as a file", async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "occupied"), "a file");

    await expect(runInit({ dir: "occupied" }, { cwd, stdinIsTTY: false })).rejects.toThrow(
      /create-solidraw: occupied exists and is not a directory/,
    );
    expect(readFileSync(path.join(cwd, "occupied"), "utf8")).toBe("a file");
  });
});

describe("next steps", () => {
  it("prints npm commands by default", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit({ dir: "my-app" }, { cwd, stdinIsTTY: false, env: {} });

    const text = output();
    expect(text).toContain("Done. Now run:");
    expect(text).toContain("cd my-app");
    expect(text).toContain("npm install");
    expect(text).toContain("npm run dev");
  });

  it("follows the detected package manager", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit(
      { dir: "my-app" },
      { cwd, stdinIsTTY: false, env: { npm_config_user_agent: "pnpm/10.33.4 npm/? node/v22.0.0 linux x64" } },
    );

    const text = output();
    expect(text).toContain("pnpm install");
    expect(text).toContain("pnpm dev");
  });

  it("falls back to npm for a blank user agent", async () => {
    const cwd = tempDir();
    const output = captureStdout();

    await runInit({ dir: "my-app" }, { cwd, stdinIsTTY: false, env: { npm_config_user_agent: " " } });

    expect(output()).toContain("npm install");
  });
});

const installFakePm = (cwd: string, body: string): { bin: string; log: string } => {
  const bin = path.join(cwd, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const log = path.join(cwd, "pm.log");
  const script = path.join(bin, "fakepm");
  writeFileSync(script, `#!/bin/sh\n${body}\n`);
  chmodSync(script, 0o755);
  return { bin, log };
};

const fakePmEnv = (bin: string) => ({
  ...process.env,
  PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  npm_config_user_agent: "fakepm/1.0.0",
});

const itPosix = process.platform === "win32" ? it.skip : it;

describe("--immediate", () => {
  itPosix("installs and runs dev with the detected package manager", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "my-app");
    const { bin, log } = installFakePm(cwd, `echo "$PWD $*" >> ${JSON.stringify(path.join(cwd, "pm.log"))}`);
    const output = captureStdout();

    await runInit(
      { dir: "my-app", immediate: true },
      { cwd, stdinIsTTY: false, env: fakePmEnv(bin) },
    );

    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([`${root} install`, `${root} run dev`]);
    expect(output()).not.toContain("Done. Now run:");
  });

  itPosix("stops before dev when install fails", async () => {
    const cwd = tempDir();
    const { bin, log } = installFakePm(
      cwd,
      `if [ "$1" = "install" ]; then exit 3; fi\necho "$PWD $*" >> ${JSON.stringify(path.join(cwd, "pm.log"))}`,
    );
    captureStdout();

    await expect(
      runInit({ dir: "my-app", immediate: true }, { cwd, stdinIsTTY: false, env: fakePmEnv(bin) }),
    ).rejects.toThrow(/create-solidraw: fakepm install exited with code 3/);
    expect(existsSync(log)).toBe(false);
  });

  itPosix("reports an install terminated by a signal", async () => {
    const cwd = tempDir();
    const { bin, log } = installFakePm(
      cwd,
      `if [ "$1" = "install" ]; then kill -TERM $$; fi\necho "$PWD $*" >> ${JSON.stringify(path.join(cwd, "pm.log"))}`,
    );
    captureStdout();

    await expect(
      runInit({ dir: "my-app", immediate: true }, { cwd, stdinIsTTY: false, env: fakePmEnv(bin) }),
    ).rejects.toThrow(/fakepm install was terminated by SIGTERM/);
    expect(existsSync(log)).toBe(false);
  });

  itPosix("reports a failing dev command", async () => {
    const cwd = tempDir();
    const root = path.join(cwd, "my-app");
    const { bin, log } = installFakePm(
      cwd,
      `if [ "$1" = "run" ]; then exit 2; fi\necho "$PWD $*" >> ${JSON.stringify(path.join(cwd, "pm.log"))}`,
    );
    captureStdout();

    await expect(
      runInit({ dir: "my-app", immediate: true }, { cwd, stdinIsTTY: false, env: fakePmEnv(bin) }),
    ).rejects.toThrow(/fakepm run dev exited with code 2/);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([`${root} install`]);
  });

  itPosix("never spawns when immediate is false", async () => {
    const cwd = tempDir();
    const { bin, log } = installFakePm(cwd, `echo "$PWD $*" >> ${JSON.stringify(path.join(cwd, "pm.log"))}`);
    captureStdout();

    await runInit(
      { dir: "my-app", immediate: false, interactive: false },
      { cwd, env: fakePmEnv(bin) },
    );

    expect(existsSync(log)).toBe(false);
    expect(existsSync(path.join(cwd, "my-app", "package.json"))).toBe(true);
  });
});

describe("helpers", () => {
  it("normalises target dirs", () => {
    expect(formatTargetDir("  my-app//  ")).toBe("my-app");
    expect(formatTargetDir(".")).toBe(".");
    expect(formatTargetDir("")).toBe("");
  });

  it("parses the package manager from a user agent", () => {
    expect(pkgFromUserAgent(undefined)).toBeUndefined();
    expect(pkgFromUserAgent("")).toBeUndefined();
    expect(pkgFromUserAgent("yarn/1.22.0 npm/? node/v20")).toEqual({ name: "yarn", version: "1.22.0" });
  });

  it("renders the install and run commands per package manager", () => {
    const table: Array<[string, string[], string[]]> = [
      ["npm", ["npm", "install"], ["npm", "run", "dev"]],
      ["pnpm", ["pnpm", "install"], ["pnpm", "dev"]],
      ["yarn", ["yarn"], ["yarn", "dev"]],
      ["bun", ["bun", "install"], ["bun", "dev"]],
      ["deno", ["deno", "install"], ["deno", "task", "dev"]],
      ["cnpm", ["cnpm", "install"], ["cnpm", "run", "dev"]],
    ];
    for (const [pm, install, run] of table) {
      expect(installCommand(pm)).toEqual(install);
      expect(runCommand(pm, "dev")).toEqual(run);
    }
  });

  it("validates package names", () => {
    for (const name of ["my-app", "@scope/pkg", "a.b_c~d"]) {
      expect(isValidPackageName(name)).toBe(true);
    }
    for (const name of ["My App", ".hidden", "_x", "a b"]) {
      expect(isValidPackageName(name)).toBe(false);
    }
  });

  it("derives a valid package name", () => {
    expect(toValidPackageName("  My Cool_App!  ")).toBe("my-cool-app-");
    expect(toValidPackageName("._Foo")).toBe("-foo");
  });

  it("detects empty directories", () => {
    const cwd = tempDir();
    const root = path.join(cwd, "dir");
    expect(isEmptyDir(root)).toBe(true);
    mkdirSync(root);
    expect(isEmptyDir(root)).toBe(true);
    mkdirSync(path.join(root, ".git"));
    expect(isEmptyDir(root)).toBe(true);
    writeFileSync(path.join(root, "file.txt"), "");
    expect(isEmptyDir(root)).toBe(false);
  });
});
