/**
 * `solidraw upgrade`: move a project (or the global scratchpad) to the latest
 * released CLI, then keep its declared `solid-js` range in step with the new
 * CLI's peer range.
 *
 * The command is explicit and one-directional: it always asks npm for `latest`
 * and never runs from `open` or `export`. The registry lookup and the install
 * go through injectable seams so tests can cover package-manager detection and
 * the dependency sections without touching a registry.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** What the registry's `latest` solidraw release is and which solid-js it needs. */
export type LatestRelease = { version: string; solidPeer?: string };

/** Look up `solidraw@latest` without installing it; tests may replace it. */
export type ReleaseLookup = (options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => LatestRelease | Promise<LatestRelease>;

export type UpgradeContext = {
  /** Base for a relative target directory (default: process.cwd()). */
  cwd?: string;
  /** Home directory used by `--scratch` (default: os.homedir()). */
  homedir?: string;
  /** Environment passed to the package manager (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Test seam; default runs the package manager with inherited stdio. */
  runner?: UpgradeRunner;
  /** Test seam; default asks `npm view` for the latest release. */
  lookup?: ReleaseLookup;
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

/**
 * The package-manager command that installs what package.json declares and
 * may rewrite the lockfile to match. pnpm freezes the lockfile under CI by
 * default, and Yarn Berry makes installs immutable there; this command exists
 * to change dependency ranges, so both are told to update it. Yarn's switch is
 * an environment variable because Yarn 1 does not know `--no-immutable`.
 */
export function installCommand(
  pm: PackageManager,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  switch (pm) {
    case "pnpm":
      return { command: pm, args: ["install", "--no-frozen-lockfile"], env };
    case "yarn":
      return { command: pm, args: ["install"], env: { ...env, YARN_ENABLE_IMMUTABLE_INSTALLS: "false" } };
    default:
      return { command: pm, args: ["install"], env };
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

// Windows needs a shell to run the package managers' `.cmd` shims. No argument
// passed through it holds a character that cmd.exe reinterprets (`^`, `&`, `|`,
// `<`, `>`): version ranges go into package.json, never onto the command line.
const useShell = process.platform === "win32";

function defaultRunner(): UpgradeRunner {
  return (command, args, options) => {
    const result = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
      shell: useShell,
    });
    return { status: result.status, signal: result.signal, error: result.error };
  };
}

/** Parse `npm view solidraw@latest version peerDependencies --json`. */
export function parseReleaseView(stdout: string): LatestRelease {
  const parsed = JSON.parse(stdout) as unknown;
  const view = (Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed) as {
    version?: unknown;
    peerDependencies?: Record<string, unknown>;
  } | null;
  const version = view?.version;
  if (typeof version !== "string" || version === "") {
    throw new Error("the registry did not report a version");
  }
  const peer = view?.peerDependencies?.["solid-js"];
  return typeof peer === "string" ? { version, solidPeer: peer } : { version };
}

const defaultLookup: ReleaseLookup = ({ cwd, env }) => {
  const args = ["view", "solidraw@latest", "version", "peerDependencies", "--json"];
  const result = spawnSync("npm", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    shell: useShell,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`\`npm ${args.join(" ")}\` exited with code ${result.status ?? result.signal}`);
  }
  return parseReleaseView(result.stdout);
};

/**
 * Set one entry in place: keep the section that already declares `name` (else
 * `fallback`) and the key's position, so the manifest diff stays one line.
 */
function setDependency(
  pkg: Record<string, unknown>,
  name: string,
  range: string,
  fallback: DependencySection,
): DependencySection {
  const section = declaredSection(pkg as PackageJson, name) ?? fallback;
  const deps = (pkg[section] ?? {}) as Record<string, string>;
  deps[name] = range;
  pkg[section] = deps;
  return section;
}

function sectionLabel(section: DependencySection): string {
  return section === "devDependencies" ? "devDependency" : "dependency";
}

/** Serialize with the manifest's own indentation, line endings and final newline. */
function formatLike(original: string, pkg: Record<string, unknown>): string {
  const indent = /^[{[]\r?\n([ \t]+)\S/.exec(original)?.[1] ?? 2;
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const body = JSON.stringify(pkg, null, indent).replace(/\n/g, eol);
  return /\r?\n$/.test(original) ? body + eol : body;
}

/**
 * Upgrade one project. `args.dir` is used for a normal project; `--scratch`
 * recomputes the fixed path from `ctx.homedir`, so tests never touch the real
 * home directory.
 *
 * The new CLI and its solid-js range are written to package.json together and
 * resolved by one install. So the package manager never sees the new CLI next
 * to an incompatible solid-js (npm refuses that graph with ERESOLVE), and the
 * peer range comes from the registry, not from a `node_modules` layout that
 * workspace hoisting may have moved.
 */
export async function runUpgrade(args: UpgradeArgs, ctx: UpgradeContext = {}): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const env = ctx.env ?? process.env;
  const homedir = ctx.homedir;
  const log = ctx.log ?? ((message: string) => console.error(message));
  const runner = ctx.runner ?? defaultRunner();
  const lookup = ctx.lookup ?? defaultLookup;
  const targetDir = args.scratch ? scratchpadDir(homedir) : path.resolve(cwd, args.dir);

  if (args.scratch) assertScratchpadInitialized(targetDir);
  if (!isDirectory(targetDir)) {
    throw new Error(`solidraw: ${targetDir} does not exist`);
  }
  const manifestPath = path.join(targetDir, "package.json");
  if (!isFile(manifestPath)) {
    throw new Error(`solidraw: ${targetDir} is not a SoliDraw project (missing package.json)`);
  }

  let original: string;
  let pkg: Record<string, unknown>;
  try {
    original = readFileSync(manifestPath, "utf8");
    pkg = JSON.parse(original) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `solidraw: could not read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const pm = detectPackageManager(targetDir, pkg as PackageJson, env);
  const options: UpgradeCommandOptions = { cwd: targetDir, env, stdio: "inherit" };
  log(`solidraw: upgrading solidraw to latest in ${targetDir} with ${pm}`);

  let release: LatestRelease;
  try {
    release = await lookup({ cwd: targetDir, env });
  } catch (error) {
    throw new Error(
      `solidraw: could not look up solidraw@latest: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // A project that has not listed the CLI yet gets a devDependency, matching
  // what the scaffold writes; one without solid-js gets a dependency.
  const solidrawRange = `^${release.version}`;
  const solidrawSection = setDependency(pkg, "solidraw", solidrawRange, "devDependencies");
  log(`solidraw: ${sectionLabel(solidrawSection)} solidraw@${solidrawRange}`);

  const peer = release.solidPeer;
  const declared = pkg as PackageJson;
  const current = declared.dependencies?.["solid-js"] ?? declared.devDependencies?.["solid-js"];
  const syncSolid = peer !== undefined && current !== peer;
  if (syncSolid) {
    const solidSection = setDependency(pkg, "solid-js", peer, "dependencies");
    log(`solidraw: ${sectionLabel(solidSection)} solid-js@${peer}`);
  }

  // The install may write a lockfile before a later step (a lifecycle script)
  // fails; keep each one's bytes so a failure can put both files back together.
  const lockfiles = LOCKFILES.map(([file]) => {
    const lockPath = path.join(targetDir, file);
    return { lockPath, before: isFile(lockPath) ? readFileSync(lockPath) : undefined };
  });

  writeFileSync(manifestPath, formatLike(original, pkg));
  const install = installCommand(pm, env);
  try {
    await runCommand(runner, install.command, install.args, { ...options, env: install.env });
  } catch (error) {
    // Leave the project as it was: a failed install must not strand a
    // package.json, or a lockfile, that names versions nothing installed.
    writeFileSync(manifestPath, original);
    for (const { lockPath, before } of lockfiles) {
      if (before !== undefined) writeFileSync(lockPath, before);
      else rmSync(lockPath, { force: true });
    }
    throw error;
  }

  if (peer === undefined) {
    log("solidraw: upgraded solidraw to latest (no solid-js peer range)");
  } else if (syncSolid) {
    log(`solidraw: upgraded solidraw to latest; synced solid-js to ${peer}`);
  } else {
    log(`solidraw: upgraded solidraw to latest; solid-js ${peer} already matches`);
  }
}
