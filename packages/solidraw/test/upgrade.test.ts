import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UpgradeArgs } from "../src/args.ts";
import {
  declaredSection,
  detectPackageManager,
  installCommand,
  type LatestRelease,
  parseReleaseView,
  type ReleaseLookup,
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

type Call = { command: string; args: string[]; cwd: string; manifest: Record<string, unknown> };

/** Records each command with the package.json the package manager would resolve. */
function fakeRunner(options: { failAt?: number } = {}): { runner: UpgradeRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: UpgradeRunner = (command, args, opts): UpgradeCommandResult => {
    const manifest = JSON.parse(readFileSync(path.join(opts.cwd, "package.json"), "utf8"));
    calls.push({ command, args: [...args], cwd: opts.cwd, manifest });
    if (options.failAt === calls.length) return { status: 1 };
    return { status: 0 };
  };
  return { runner, calls };
}

/** `null` stands for a release that declares no solid-js peer. */
function release(solidPeer: string | null = "^2.0.3", version = "9.9.9"): ReleaseLookup {
  const result: LatestRelease = solidPeer === null ? { version } : { version, solidPeer };
  return () => result;
}

function makeProject(pkg: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const dir = tempDir();
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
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

describe("dependency sections and install commands", () => {
  it("keeps the section that already declares the package", () => {
    expect(declaredSection({ dependencies: { solidraw: "^1" } }, "solidraw")).toBe("dependencies");
    expect(declaredSection({ devDependencies: { solidraw: "^1" } }, "solidraw")).toBe("devDependencies");
    expect(declaredSection({}, "solidraw")).toBeUndefined();
  });

  it("installs with each package manager and puts no version range on the command line", () => {
    const env = { CI: "true" };
    expect(installCommand("npm", env)).toEqual({ command: "npm", args: ["install"], env });
    expect(installCommand("bun", env)).toEqual({ command: "bun", args: ["install"], env });
    expect(installCommand("pnpm", env)).toEqual({ command: "pnpm", args: ["install", "--no-frozen-lockfile"], env });
    expect(installCommand("yarn", env)).toEqual({
      command: "yarn",
      args: ["install"],
      env: { CI: "true", YARN_ENABLE_IMMUTABLE_INSTALLS: "false" },
    });
    expect(env).toEqual({ CI: "true" });
  });
});

describe("registry lookup", () => {
  it("reads the version and solid-js peer from npm view output", () => {
    expect(parseReleaseView(JSON.stringify({ version: "0.5.0", peerDependencies: { "solid-js": "^2.0.3" } }))).toEqual({
      version: "0.5.0",
      solidPeer: "^2.0.3",
    });
    expect(parseReleaseView(JSON.stringify({ version: "0.5.0" }))).toEqual({ version: "0.5.0" });
    expect(parseReleaseView(JSON.stringify([{ version: "0.4.0" }, { version: "0.5.0" }]))).toEqual({ version: "0.5.0" });
  });

  it("rejects output without a version", () => {
    expect(() => parseReleaseView("{}")).toThrow(/did not report a version/);
  });
});

describe("runUpgrade", () => {
  it("adds solidraw as a devDependency and a missing solid-js, resolved by one install", async () => {
    const dir = makeProject({ name: "app" });
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "npm", args: ["install"], cwd: dir });
    expect(calls[0]!.manifest).toEqual({
      name: "app",
      devDependencies: { solidraw: "^9.9.9" },
      dependencies: { "solid-js": "^2.0.3" },
    });
    expect(messages.join("\n")).toContain("upgrading solidraw to latest");
    expect(messages.join("\n")).toContain("synced solid-js to ^2.0.3");
  });

  it("changes solidraw and an outdated solid-js in the same install, keeping their sections", async () => {
    const dir = makeProject({
      name: "app",
      dependencies: { solidraw: "^0.1.0", "solid-js": "^1.9.0", other: "1.0.0" },
    });
    const { runner, calls } = fakeRunner();

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log: () => {} });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.manifest).toEqual({
      name: "app",
      dependencies: { solidraw: "^9.9.9", "solid-js": "^2.0.3", other: "1.0.0" },
    });
  });

  it("leaves a matching solid-js alone", async () => {
    const dir = makeProject({ name: "app", devDependencies: { "solid-js": "^2.0.3" } });
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.manifest).toEqual({
      name: "app",
      devDependencies: { "solid-js": "^2.0.3", solidraw: "^9.9.9" },
    });
    expect(messages.join("\n")).toContain("already matches");
  });

  it("touches only solidraw when the CLI declares no solid-js peer", async () => {
    const dir = makeProject({ name: "app", dependencies: { "solid-js": "^1.9.0" } });
    const { runner, calls } = fakeRunner();
    const { messages, log } = logs();

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(null), env: {}, log });

    expect(calls[0]!.manifest).toEqual({
      name: "app",
      dependencies: { "solid-js": "^1.9.0" },
      devDependencies: { solidraw: "^9.9.9" },
    });
    expect(messages.join("\n")).toContain("no solid-js peer range");
  });

  it("keeps the manifest's indentation, line endings and final newline", async () => {
    const dir = tempDir();
    const original = '{\r\n\t"name": "app",\r\n\t"devDependencies": {\r\n\t\t"solidraw": "^0.1.0"\r\n\t}\r\n}';
    writeFileSync(path.join(dir, "package.json"), original);
    const { runner } = fakeRunner();

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(null), env: {}, log: () => {} });

    expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(original.replace("^0.1.0", "^9.9.9"));
  });

  it("uses the detected package manager and passes the environment", async () => {
    const dir = makeProject({ name: "app", dependencies: { "solid-js": "^1.0.0" } }, { "pnpm-lock.yaml": "" });
    let seenEnv: NodeJS.ProcessEnv | undefined;
    let lookupEnv: NodeJS.ProcessEnv | undefined;
    const calls: string[][] = [];
    const runner: UpgradeRunner = (command, args, opts) => {
      calls.push([command, ...args]);
      seenEnv = opts.env;
      return { status: 0 };
    };
    const lookup: ReleaseLookup = (opts) => {
      lookupEnv = opts.env;
      return { version: "9.9.9", solidPeer: "^2.0.3" };
    };
    const env = { CI: "1", npm_config_user_agent: "yarn/1.0" };

    await runUpgrade(upgradeArgs(dir), { runner, lookup, env, log: () => {} });

    expect(calls).toEqual([["pnpm", "install", "--no-frozen-lockfile"]]);
    expect(seenEnv).toBe(env);
    expect(lookupEnv).toBe(env);
  });

  it("restores package.json when the install fails", async () => {
    const dir = makeProject({ name: "app", dependencies: { "solid-js": "^1.9.0" } });
    const before = readFileSync(path.join(dir, "package.json"), "utf8");
    const { runner, calls } = fakeRunner({ failAt: 1 });

    await expect(runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log: () => {} })).rejects.toThrow(
      /`npm install` exited with code 1/,
    );
    expect(calls).toHaveLength(1);
    expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(before);
  });

  it("restores the lockfile too when the install writes it and then fails", async () => {
    const dir = makeProject({ name: "app" }, { "package-lock.json": '{"lockfileVersion":3}\n' });
    const runner: UpgradeRunner = (_command, _args, opts) => {
      // npm writes the lockfile, then a lifecycle script fails.
      writeFileSync(path.join(opts.cwd, "package-lock.json"), '{"upgraded":true}\n');
      writeFileSync(path.join(opts.cwd, "yarn.lock"), "stray\n");
      return { status: 1 };
    };

    await expect(runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log: () => {} })).rejects.toThrow(
      /exited with code 1/,
    );
    expect(readFileSync(path.join(dir, "package-lock.json"), "utf8")).toBe('{"lockfileVersion":3}\n');
    expect(existsSync(path.join(dir, "yarn.lock"))).toBe(false);
  });

  it("lets yarn update its lockfile under CI without changing the caller's environment", async () => {
    const dir = makeProject({ name: "app" }, { "yarn.lock": "" });
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const runner: UpgradeRunner = (_command, _args, opts) => {
      seenEnv = opts.env;
      return { status: 0 };
    };
    const env = { CI: "true" };

    await runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env, log: () => {} });

    expect(seenEnv).toEqual({ CI: "true", YARN_ENABLE_IMMUTABLE_INSTALLS: "false" });
    expect(env).toEqual({ CI: "true" });
  });

  it("reports a runner that throws and restores package.json", async () => {
    const dir = makeProject({ name: "app" });
    const before = readFileSync(path.join(dir, "package.json"), "utf8");
    const runner: UpgradeRunner = () => {
      throw new Error("spawn ENOENT");
    };
    await expect(runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log: () => {} })).rejects.toThrow(
      /could not run `npm install`: spawn ENOENT/,
    );
    expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(before);
  });

  it("fails before changing anything when the registry lookup fails", async () => {
    const dir = makeProject({ name: "app" });
    const before = readFileSync(path.join(dir, "package.json"), "utf8");
    const { runner, calls } = fakeRunner();
    const lookup: ReleaseLookup = () => {
      throw new Error("offline");
    };

    await expect(runUpgrade(upgradeArgs(dir), { runner, lookup, env: {}, log: () => {} })).rejects.toThrow(
      /could not look up solidraw@latest: offline/,
    );
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(dir, "package.json"), "utf8")).toBe(before);
  });

  it("rejects a missing directory and a missing package.json", async () => {
    const { runner } = fakeRunner();
    await expect(
      runUpgrade(upgradeArgs(path.join(tempDir(), "missing")), { runner, lookup: release(), env: {}, log: () => {} }),
    ).rejects.toThrow(/does not exist/);

    const dir = tempDir();
    await expect(runUpgrade(upgradeArgs(dir), { runner, lookup: release(), env: {}, log: () => {} })).rejects.toThrow(
      /missing package\.json/,
    );
  });

  it("uses the injected home directory for --scratch and fails before any command when uninitialized", async () => {
    const home = tempDir();
    const { runner, calls } = fakeRunner();

    await expect(
      runUpgrade(
        { command: "upgrade", dir: "", scratch: true },
        { homedir: home, runner, lookup: release(), env: {}, log: () => {} },
      ),
    ).rejects.toThrow(/~\/\.solidraw\/scratchpad.*not initialized.*npm create solidraw@latest -- --scratch/s);

    expect(calls).toEqual([]);
    expect(() => rmSync(path.join(home, ".solidraw"), { recursive: true, force: true })).not.toThrow();
  });

  it("upgrades an initialized scratchpad without touching the real home directory", async () => {
    const home = tempDir();
    const scratch = path.join(home, ".solidraw", "scratchpad");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(
      path.join(scratch, "package.json"),
      JSON.stringify({ name: "solidraw-scratchpad", devDependencies: { solidraw: "^1" } }),
    );
    const { runner, calls } = fakeRunner();

    await runUpgrade(
      { command: "upgrade", dir: "", scratch: true },
      { homedir: home, runner, lookup: release(), env: {}, log: () => {} },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "npm", args: ["install"], cwd: scratch });
    expect(calls[0]!.manifest).toEqual({
      name: "solidraw-scratchpad",
      devDependencies: { solidraw: "^9.9.9" },
      dependencies: { "solid-js": "^2.0.3" },
    });
  });
});
