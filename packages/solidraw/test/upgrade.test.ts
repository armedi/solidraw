import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UpgradeArgs } from "../src/args.ts";
import {
  addCommand,
  declaredSection,
  detectPackageManager,
  runUpgrade,
  type UpgradeCommandResult,
  type UpgradeRunner,
} from "../src/upgrade.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-upgrade-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

type Call = { command: string; args: string[]; cwd: string };

function fakeRunner(
  options: { failAt?: number; create?: (call: Call) => void } = {},
): { runner: UpgradeRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: UpgradeRunner = (command, args, opts): UpgradeCommandResult => {
    const call = { command, args: [...args], cwd: opts.cwd };
    calls.push(call);
    if (options.failAt === calls.length) return { status: 1 };
    options.create?.(call);
    return { status: 0 };
  };
  return { runner, calls };
}

function makeProject(
  pkg: Record<string, unknown>,
  installedPeer?: string,
  extra: Record<string, string> = {},
): string {
  const dir = tempDir();
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  mkdirSync(path.join(dir, "node_modules", "solidraw"), { recursive: true });
  writeFileSync(
    path.join(dir, "node_modules", "solidraw", "package.json"),
    JSON.stringify({
      name: "solidraw",
      version: "9.9.9",
      ...(installedPeer === undefined ? {} : { peerDependencies: { "solid-js": installedPeer } }),
    }),
  );
  for (const [file, contents] of Object.entries(extra)) writeFileSync(path.join(dir, file), contents);
  return dir;
}

function upgradeArgs(dir: string, scratch = false): UpgradeArgs {
  return { command: "upgrade", dir, scratch };
}

const logs = () => {
  const messages: string[] = [];
  return { messages, log: (message: string) => messages.push(message) };
};

describe("package manager detection", () => {
  it("prefers a lockfile over packageManager", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "package-lock.json"), "{}");
    expect(detectPackageManager(dir, { packageManager: "pnpm@10.33.4" }, {})).toBe("npm");
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ] as const)("maps %s to %s", (file, expected) => {
    const dir = tempDir();
    writeFileSync(path.join(dir, file), "");
    expect(detectPackageManager(dir, {}, {})).toBe(expected);
  });

  it("reads packageManager, then the user agent, then npm", () => {
    const dir = tempDir();
    expect(detectPackageManager(dir, { packageManager: "pnpm@10.33.4+sha512.abc" }, {})).toBe("pnpm");
    expect(detectPackageManager(dir, { packageManager: "corepack" }, { npm_config_user_agent: "yarn/1.22 npm/? node/v22" })).toBe(
      "yarn",
    );
    expect(detectPackageManager(dir, {}, { npm_config_user_agent: "bun/1.2.0 npm/? node/v22" })).toBe("bun");
    expect(detectPackageManager(dir, {}, {})).toBe("npm");
  });
});

describe("dependency sections and add commands", () => {
  it("keeps the section that already declares the package", () => {
    expect(declaredSection({ dependencies: { solidraw: "^1" } }, "solidraw")).toBe("dependencies");
    expect(declaredSection({ devDependencies: { solidraw: "^1" } }, "solidraw")).toBe("devDependencies");
    expect(declaredSection({}, "solidraw")).toBeUndefined();
  });

  it("renders each package manager's add command in both sections", () => {
    expect(addCommand("npm", "solidraw@latest", "devDependencies")).toEqual({
      command: "npm",
      args: ["install", "--save-dev", "solidraw@latest"],
    });
    expect(addCommand("npm", "solidraw@latest", "dependencies")).toEqual({
      command: "npm",
      args: ["install", "--save", "solidraw@latest"],
    });
    expect(addCommand("pnpm", "solidraw@latest", "devDependencies").args).toEqual([
      "add",
      "-D",
      "solidraw@latest",
    ]);
    expect(addCommand("pnpm", "solidraw@latest", "dependencies").args).toEqual(["add", "solidraw@latest"]);
    expect(addCommand("yarn", "solidraw@latest", "devDependencies").args).toEqual([
      "add",
      "-D",
      "solidraw@latest",
    ]);
    expect(addCommand("yarn", "solidraw@latest", "dependencies").args).toEqual(["add", "solidraw@latest"]);
    expect(addCommand("bun", "solidraw@latest", "devDependencies").args).toEqual([
      "add",
      "-d",
      "solidraw@latest",
    ]);
    expect(addCommand("bun", "solidraw@latest", "dependencies").args).toEqual(["add", "solidraw@latest"]);
  });
});

describe("runUpgrade", () => {
  it("installs solidraw as a devDependency by default, then syncs a missing solid-js", async () => {
    const dir = makeProject({ name: "app" }, "^2.0.3");
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, env: {}, log });

    expect(calls).toEqual([
      { command: "npm", args: ["install", "--save-dev", "solidraw@latest"], cwd: dir },
      { command: "npm", args: ["install", "--save", "solid-js@^2.0.3"], cwd: dir },
    ]);
    expect(messages.join("\n")).toContain("upgrading solidraw to latest");
    expect(messages.join("\n")).toContain("synced solid-js to ^2.0.3");
  });

  it("keeps solidraw in dependencies and updates an outdated solid-js there", async () => {
    const dir = makeProject(
      { name: "app", dependencies: { solidraw: "^1.0.0", "solid-js": "^1.9.0" } },
      "^2.0.3",
    );
    const { runner, calls } = fakeRunner();

    await runUpgrade(upgradeArgs(dir), { runner, env: {}, log: () => {} });

    expect(calls).toEqual([
      { command: "npm", args: ["install", "--save", "solidraw@latest"], cwd: dir },
      { command: "npm", args: ["install", "--save", "solid-js@^2.0.3"], cwd: dir },
    ]);
  });

  it("does nothing more when the solid-js range already matches", async () => {
    const dir = makeProject({ name: "app", dependencies: { "solid-js": "^2.0.3" } }, "^2.0.3");
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, env: {}, log });

    expect(calls).toHaveLength(1);
    expect(messages.join("\n")).toContain("already matches");
  });

  it("stops after solidraw when the CLI declares no solid-js peer", async () => {
    const dir = makeProject({ name: "app" }, undefined);
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, env: {}, log });

    expect(calls).toHaveLength(1);
    expect(messages.join("\n")).toContain("no solid-js peer range");
  });

  it("uses the detected package manager and passes the environment", async () => {
    const dir = makeProject({ name: "app", dependencies: { "solid-js": "^1.0.0" } }, "^2.0.3", {
      "pnpm-lock.yaml": "",
    });
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const calls: Call[] = [];
    const runner: UpgradeRunner = (command, args, opts) => {
      calls.push({ command, args: [...args], cwd: opts.cwd });
      seenEnv = opts.env;
      return { status: 0 };
    };
    const env = { CI: "1", npm_config_user_agent: "yarn/1.0" };

    await runUpgrade(upgradeArgs(dir), { runner, env, log: () => {} });

    expect(calls).toEqual([
      { command: "pnpm", args: ["add", "-D", "solidraw@latest"], cwd: dir },
      { command: "pnpm", args: ["add", "solid-js@^2.0.3"], cwd: dir },
    ]);
    expect(seenEnv).toBe(env);
  });

  it("reports a failing package-manager command and never syncs solid-js", async () => {
    const dir = makeProject({ name: "app" }, "^2.0.3");
    const { runner, calls } = fakeRunner({ failAt: 1 });

    await expect(runUpgrade(upgradeArgs(dir), { runner, env: {}, log: () => {} })).rejects.toThrow(
      /`npm install --save-dev solidraw@latest` exited with code 1/,
    );
    expect(calls).toHaveLength(1);
  });

  it("reports a runner that throws", async () => {
    const dir = makeProject({ name: "app" }, "^2.0.3");
    const runner: UpgradeRunner = () => {
      throw new Error("spawn ENOENT");
    };
    await expect(runUpgrade(upgradeArgs(dir), { runner, env: {}, log: () => {} })).rejects.toThrow(
      /could not run `npm install --save-dev solidraw@latest`: spawn ENOENT/,
    );
  });

  it("fails when the freshly installed CLI manifest is missing", async () => {
    const dir = makeProject({ name: "app" }, "^2.0.3");
    rmSync(path.join(dir, "node_modules", "solidraw"), { recursive: true, force: true });
    const { runner } = fakeRunner();

    await expect(runUpgrade(upgradeArgs(dir), { runner, env: {}, log: () => {} })).rejects.toThrow(
      /could not read .*node_modules[/\\]solidraw[/\\]package.json after upgrading/,
    );
  });

  it("rejects a missing directory and a missing package.json", async () => {
    const { runner } = fakeRunner();
    await expect(
      runUpgrade(upgradeArgs(path.join(tempDir(), "missing")), { runner, env: {}, log: () => {} }),
    ).rejects.toThrow(/does not exist/);

    const dir = tempDir();
    await expect(runUpgrade(upgradeArgs(dir), { runner, env: {}, log: () => {} })).rejects.toThrow(
      /missing package\.json/,
    );
  });

  it("uses the injected home directory for --scratch and fails before any command when uninitialized", async () => {
    const home = tempDir();
    const { runner, calls } = fakeRunner();

    await expect(
      runUpgrade({ command: "upgrade", dir: "", scratch: true }, { homedir: home, runner, env: {}, log: () => {} }),
    ).rejects.toThrow(/~\/\.solidraw\/scratchpad.*not initialized.*npm create solidraw@latest -- --scratch/s);

    expect(calls).toEqual([]);
    expect(() => rmSync(path.join(home, ".solidraw"), { recursive: true, force: true })).not.toThrow();
  });

  it("upgrades an initialized scratchpad without touching the real home directory", async () => {
    const home = tempDir();
    const scratch = path.join(home, ".solidraw", "scratchpad");
    mkdirSync(path.join(scratch, "node_modules", "solidraw"), { recursive: true });
    writeFileSync(
      path.join(scratch, "package.json"),
      JSON.stringify({ name: "solidraw-scratchpad", devDependencies: { solidraw: "^1" } }),
    );
    writeFileSync(
      path.join(scratch, "node_modules", "solidraw", "package.json"),
      JSON.stringify({ peerDependencies: { "solid-js": "^2.0.3" } }),
    );
    const { runner, calls } = fakeRunner();

    await runUpgrade({ command: "upgrade", dir: "", scratch: true }, { homedir: home, runner, env: {}, log: () => {} });

    expect(calls[0]).toEqual({ command: "npm", args: ["install", "--save-dev", "solidraw@latest"], cwd: scratch });
    expect(calls[1]).toEqual({ command: "npm", args: ["install", "--save", "solid-js@^2.0.3"], cwd: scratch });
  });
});
