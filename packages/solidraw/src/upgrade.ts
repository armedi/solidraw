/**
 * `solidraw upgrade`: move a project (or the global scratchpad) to the latest
 * released CLI, then keep its declared `solid-js` range in step with the new
 * CLI's peer range.
 *
 * The command is explicit and one-directional: it always asks npm for `latest`
 * and never runs from `open` or `export`. Every side effect goes through an
 * injectable runner so tests can cover package-manager detection and the
 * dependency sections without touching a registry.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { UpgradeArgs } from "./args.js";
import { assertScratchpadInitialized, scratchpadDir } from "./scratch.js";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type DependencySection = "dependencies" | "devDependencies";

type PackageJson = {
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

export type UpgradeCommandOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: "inherit";
};

export type UpgradeCommandResult = {
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
};

/** Spawn one package-manager command. Sync by default; tests may replace it. */
export type UpgradeRunner = (
  command: string,
  args: string[],
  options: UpgradeCommandOptions,
) => UpgradeCommandResult | Promise<UpgradeCommandResult>;

export type UpgradeContext = {
  /** Base for a relative target directory (default: process.cwd()). */
  cwd?: string;
  /** Home directory used by `--scratch` (default: os.homedir()). */
  homedir?: string;
  /** Environment passed to the package manager (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Test seam; default runs the package manager with inherited stdio. */
  runner?: UpgradeRunner;
  /** Progress sink (default writes to stderr). */
  log?: (message: string) => void;
};

const LOCKFILES: Array<[string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function isDirectory(dir: string): boolean {
  return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

function readJson(file: string): PackageJson {
  return JSON.parse(readFileSync(file, "utf8")) as PackageJson;
}

function isPackageManager(value: string): value is PackageManager {
  return value === "npm" || value === "pnpm" || value === "yarn" || value === "bun";
}

/** `pnpm@10.33.4` (and Corepack's hash suffix) names pnpm. */
function packageManagerField(value: string | undefined): PackageManager | undefined {
  if (!value) return undefined;
  const name = value.split("@")[0];
  return name !== undefined && isPackageManager(name) ? name : undefined;
}

/** `pnpm/10.33.4 npm/? node/v22` names pnpm. */
function packageManagerUserAgent(value: string | undefined): PackageManager | undefined {
  if (!value) return undefined;
  const name = value.trim().split(/\s+/)[0]?.split("/")[0];
  return name !== undefined && isPackageManager(name) ? name : undefined;
}

/**
 * Priority: lockfile, then `packageManager`, then the invoking user agent,
 * then npm. A lockfile is the project's own evidence; the user agent only says
 * which tool happened to run the command.
 */
export function detectPackageManager(
  dir: string,
  pkg: PackageJson,
  env: NodeJS.ProcessEnv = process.env,
): PackageManager {
  for (const [file, manager] of LOCKFILES) {
    if (isFile(path.join(dir, file))) return manager;
  }
  return (
    packageManagerField(pkg.packageManager) ??
    packageManagerUserAgent(env.npm_config_user_agent?.trim()) ??
    "npm"
  );
}

/** The section that already declares `name`, if any. */
export function declaredSection(pkg: PackageJson, name: string): DependencySection | undefined {
  if (pkg.dependencies?.[name] !== undefined) return "dependencies";
  if (pkg.devDependencies?.[name] !== undefined) return "devDependencies";
  return undefined;
}

/** The package-manager command that adds `spec` to `section`. */
export function addCommand(
  pm: PackageManager,
  spec: string,
  section: DependencySection,
): { command: string; args: string[] } {
  const dev = section === "devDependencies";
  switch (pm) {
    case "npm":
      return { command: "npm", args: ["install", dev ? "--save-dev" : "--save", spec] };
    case "pnpm":
      return { command: "pnpm", args: ["add", ...(dev ? ["-D"] : []), spec] };
    case "yarn":
      return { command: "yarn", args: ["add", ...(dev ? ["-D"] : []), spec] };
    case "bun":
      return { command: "bun", args: ["add", ...(dev ? ["-d"] : []), spec] };
  }
}

async function runCommand(
  runner: UpgradeRunner,
  command: string,
  args: string[],
  options: UpgradeCommandOptions,
): Promise<void> {
  const shown = [command, ...args].join(" ");
  let result: UpgradeCommandResult;
  try {
    result = await runner(command, args, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`solidraw: could not run \`${shown}\`: ${message}`);
  }
  if (result.error) {
    throw new Error(`solidraw: could not run \`${shown}\`: ${result.error.message}`);
  }
  if (result.status !== 0) {
    if (typeof result.status === "number") {
      throw new Error(`solidraw: \`${shown}\` exited with code ${result.status}`);
    }
    throw new Error(`solidraw: \`${shown}\` was terminated by ${result.signal ?? "a signal"}`);
  }
}

function defaultRunner(): UpgradeRunner {
  return (command, args, options) => {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    return { status: result.status, signal: result.signal, error: result.error };
  };
}

function installResult(
  runner: UpgradeRunner,
  pm: PackageManager,
  spec: string,
  section: DependencySection,
  options: UpgradeCommandOptions,
  log: (message: string) => void,
): Promise<void> {
  const { command, args } = addCommand(pm, spec, section);
  log(`solidraw: ${section === "devDependencies" ? "devDependency" : "dependency"} ${spec} via ${pm}`);
  return runCommand(runner, command, args, options);
}

/**
 * Upgrade one project. `args.dir` is used for a normal project; `--scratch`
 * recomputes the fixed path from `ctx.homedir`, so tests never touch the real
 * home directory.
 */
export async function runUpgrade(args: UpgradeArgs, ctx: UpgradeContext = {}): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const env = ctx.env ?? process.env;
  const homedir = ctx.homedir;
  const log = ctx.log ?? ((message: string) => console.error(message));
  const runner = ctx.runner ?? defaultRunner();
  const targetDir = args.scratch ? scratchpadDir(homedir) : path.resolve(cwd, args.dir);

  if (args.scratch) assertScratchpadInitialized(targetDir);
  if (!isDirectory(targetDir)) {
    throw new Error(`solidraw: ${targetDir} does not exist`);
  }
  const manifestPath = path.join(targetDir, "package.json");
  if (!isFile(manifestPath)) {
    throw new Error(`solidraw: ${targetDir} is not a SoliDraw project (missing package.json)`);
  }

  let pkg: PackageJson;
  try {
    pkg = readJson(manifestPath);
  } catch (error) {
    throw new Error(
      `solidraw: could not read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const pm = detectPackageManager(targetDir, pkg, env);
  const options: UpgradeCommandOptions = { cwd: targetDir, env, stdio: "inherit" };
  log(`solidraw: upgrading solidraw to latest in ${targetDir} with ${pm}`);

  // Step 1: the CLI itself. A project that has not listed it yet gets a
  // devDependency, matching what the scaffold writes.
  const solidrawSection = declaredSection(pkg, "solidraw") ?? "devDependencies";
  await installResult(runner, pm, "solidraw@latest", solidrawSection, options, log);

  // Step 2: the freshly installed CLI declares the solid-js range it supports.
  // Re-read the manifest: the package manager just rewrote it.
  const installedPath = path.join(targetDir, "node_modules", "solidraw", "package.json");
  if (!isFile(installedPath)) {
    throw new Error(`solidraw: could not read ${installedPath} after upgrading solidraw`);
  }
  let installed: PackageJson;
  try {
    installed = readJson(installedPath);
  } catch (error) {
    throw new Error(
      `solidraw: could not read ${installedPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const peer = installed.peerDependencies?.["solid-js"];
  if (peer === undefined) {
    log("solidraw: upgraded solidraw to latest (no solid-js peer range)");
    return;
  }

  pkg = readJson(manifestPath);
  const current = pkg.dependencies?.["solid-js"] ?? pkg.devDependencies?.["solid-js"];
  if (current === peer) {
    log(`solidraw: upgraded solidraw to latest; solid-js ${peer} already matches`);
    return;
  }

  const solidSection = declaredSection(pkg, "solid-js") ?? "dependencies";
  await installResult(runner, pm, `solid-js@${peer}`, solidSection, options, log);
  log(`solidraw: upgraded solidraw to latest; synced solid-js to ${peer}`);
}
