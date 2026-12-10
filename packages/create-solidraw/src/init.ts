import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as prompts from "@clack/prompts";
import { DEFAULT_TARGET_DIR, type InitArgs } from "./args.js";
import { createSolidrawVersion } from "./manifest.js";

const DEFAULT_PACKAGE_NAME = "solidraw-canvas";
const SCRATCH_PACKAGE_NAME = "solidraw-scratchpad";
const SCRATCH_DISPLAY_PATH = "~/.solidraw/scratchpad";
const TEMPLATE_DIR = fileURLToPath(new URL("../template/", import.meta.url));
const RENAME_FILES: Record<string, string> = { _gitignore: ".gitignore" };

/** The fixed global scratchpad path; tests inject their own home directory. */
export function scratchpadTargetDir(homedir: string): string {
  return path.join(homedir, ".solidraw", "scratchpad");
}

export type ScaffoldFile = { path: string; contents: string };

/**
 * A user cancel (Ctrl+C, Escape, or "Cancel operation"). The CLI turns it into
 * exit code 1 without printing again; `prompts.cancel` already said so.
 */
export class CancelledError extends Error {
  constructor() {
    super("Operation cancelled");
    this.name = "CancelledError";
  }
}

/**
 * Every prompt cancel ends here, before anything is written. Declared as a
 * function so its `never` return narrows `answer` after the call.
 */
function cancelled(): never {
  prompts.cancel("Operation cancelled");
  throw new CancelledError();
}

export function formatTargetDir(dir: string): string {
  return dir.trim().replace(/\/+$/g, "");
}

export function isValidPackageName(name: string): boolean {
  return /^(?:@[a-z\d\-*~][a-z\d\-*._~]*\/)?[a-z\d\-~][a-z\d\-._~]*$/.test(name);
}

export function toValidPackageName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/^[._]/, "")
    .replace(/[^a-z\d\-~]+/g, "-");
}

export function isEmptyDir(dir: string): boolean {
  if (!existsSync(dir)) return true;
  const entries = readdirSync(dir);
  return entries.length === 0 || (entries.length === 1 && entries[0] === ".git");
}

export function emptyDir(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === ".git") continue;
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

export function pkgFromUserAgent(
  userAgent: string | undefined,
): { name: string; version: string | undefined } | undefined {
  if (!userAgent) return undefined;
  const pkgSpec = userAgent.split(" ")[0];
  if (!pkgSpec) return undefined;
  const [name, version] = pkgSpec.split("/");
  return { name: name!, version };
}

export function installCommand(pm: string): string[] {
  if (pm === "yarn") return ["yarn"];
  return [pm, "install"];
}

export function runCommand(pm: string, script: string): string[] {
  if (pm === "yarn" || pm === "pnpm" || pm === "bun") return [pm, script];
  if (pm === "deno") return [pm, "task", script];
  return [pm, "run", script];
}

export function mintPageId(): string {
  return `solidraw-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function nextStepsMessage(cwd: string, root: string, pm: string, scratch = false): string {
  let message = "Done. Now run:\n";
  if (scratch) {
    // Never print the long relative path back to the home directory.
    message += `\n  cd ${SCRATCH_DISPLAY_PATH}`;
    message += `\n  ${installCommand(pm).join(" ")}`;
    message += `\n  npx solidraw open --scratch`;
    message += `\n\nor start it with the project script:\n  ${runCommand(pm, "dev").join(" ")}`;
    return message;
  }
  if (path.resolve(root) !== path.resolve(cwd)) {
    const rel = path.relative(cwd, root);
    message += `\n  cd ${rel.includes(" ") ? `"${rel}"` : rel}`;
  }
  message += `\n  ${installCommand(pm).join(" ")}`;
  message += `\n  ${runCommand(pm, "dev").join(" ")}`;
  return message;
}

function readTemplateFiles(dir: string, prefix: string, out: ScaffoldFile[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      readTemplateFiles(abs, rel, out);
    } else {
      const basename = path.posix.basename(rel);
      const renamed = RENAME_FILES[basename];
      const target = renamed === undefined ? rel : path.posix.join(path.posix.dirname(rel), renamed);
      out.push({ path: target, contents: readFileSync(abs, "utf8") });
    }
  }
}

/**
 * The template's `package.json` owns `solid-js` and `typescript`; the
 * initializer only names the project and pins `solidraw` to its own version
 * (which `scripts/package-versions.mjs` keeps in lockstep with the CLI).
 */
function scaffoldPackageJson(contents: string, packageName: string, version: string): string {
  const pkg = JSON.parse(contents) as {
    name?: string;
    devDependencies?: Record<string, string>;
  };
  pkg.name = packageName;
  pkg.devDependencies = { solidraw: `^${version}`, ...pkg.devDependencies };
  return JSON.stringify(pkg, null, 2) + "\n";
}

export function prepareScaffold(packageName: string): ScaffoldFile[] {
  const version = createSolidrawVersion();
  const files: ScaffoldFile[] = [];
  readTemplateFiles(TEMPLATE_DIR, "", files);
  for (const file of files) {
    if (file.path === "package.json") {
      file.contents = scaffoldPackageJson(file.contents, packageName, version);
    } else if (file.path === "pages/index.tsx") {
      file.contents = `/** @solidraw-page-id ${mintPageId()} */\n${file.contents}`;
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function writeScaffold(root: string, files: ScaffoldFile[]): void {
  mkdirSync(root, { recursive: true });
  for (const file of files) {
    const abs = path.join(root, file.path);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, file.contents);
  }
}

export type InitContext = {
  /** Base for relative target dirs (default: process.cwd()). */
  cwd?: string;
  /** Home directory for `--scratch` (default: os.homedir()). */
  homedir?: string;
  /** Environment for CI/user-agent detection and for the spawned install/dev (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Overrides process.stdin.isTTY for interactivity detection. */
  stdinIsTTY?: boolean;
};

export async function runInit(args: InitArgs, ctx: InitContext = {}): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const homedir = ctx.homedir ?? os.homedir();
  const env = ctx.env ?? process.env;
  const interactive = args.interactive ?? ((ctx.stdinIsTTY ?? process.stdin.isTTY) === true && !env.CI);
  const scratch = args.scratch === true;

  // The intro gives the clack rail a matching top cap for `outro`; without it
  // the closing line renders without an opening one.
  prompts.intro("create-solidraw");

  let targetDir: string;
  let root: string;
  if (scratch) {
    // One persistent whiteboard at a fixed path: no directory prompt, and no
    // positional directory can accompany it (the parser rejects both).
    targetDir = scratchpadTargetDir(homedir);
    root = targetDir;
  } else {
    targetDir = args.dir === undefined ? "" : formatTargetDir(args.dir);
    if (targetDir === "") {
      if (interactive) {
        const answer = await prompts.text({
          message: "Project directory:",
          defaultValue: DEFAULT_TARGET_DIR,
          placeholder: DEFAULT_TARGET_DIR,
          validate: (value) => (!value || formatTargetDir(value).length > 0 ? undefined : "Invalid project directory"),
        });
        if (prompts.isCancel(answer)) cancelled();
        targetDir = formatTargetDir(answer) || DEFAULT_TARGET_DIR;
      } else {
        targetDir = DEFAULT_TARGET_DIR;
      }
    }
    root = path.resolve(cwd, targetDir);
  }

  if (existsSync(root) && !statSync(root).isDirectory()) {
    throw new Error(`create-solidraw: ${targetDir} exists and is not a directory`);
  }

  let overwrite: "yes" | "ignore" | undefined;
  if (!isEmptyDir(root)) {
    const isCwd = root === path.resolve(cwd);
    const where = isCwd ? "current directory" : `target directory "${targetDir}"`;
    if (args.overwrite === true) {
      overwrite = "yes";
    } else if (args.overwrite === false || !interactive) {
      throw new Error(
        `create-solidraw: ${where} is not empty. Pass --overwrite to remove its files (.git is kept), or choose another directory.`,
      );
    } else {
      const answer = await prompts.select({
        message: `${isCwd ? "Current directory" : `Target directory "${targetDir}"`} is not empty. Please choose how to proceed:`,
        options: [
          { label: "Cancel operation", value: "no" },
          { label: "Remove existing files and continue", value: "yes" },
          { label: "Ignore files and continue", value: "ignore" },
        ],
      });
      if (prompts.isCancel(answer) || answer === "no") cancelled();
      overwrite = answer;
    }
  }

  let packageName: string;
  if (scratch) {
    packageName = SCRATCH_PACKAGE_NAME;
  } else {
    const basename = path.basename(root);
    const candidate = basename === DEFAULT_TARGET_DIR ? DEFAULT_PACKAGE_NAME : basename;
    if (isValidPackageName(candidate)) {
      packageName = candidate;
    } else {
      const suggestedName = toValidPackageName(candidate);
      const suggested = isValidPackageName(suggestedName) ? suggestedName : DEFAULT_PACKAGE_NAME;
      if (interactive) {
        const answer = await prompts.text({
          message: "Package name:",
          defaultValue: suggested,
          placeholder: suggested,
          validate: (value) => (!value || isValidPackageName(value) ? undefined : "Invalid package.json name"),
        });
        if (prompts.isCancel(answer)) cancelled();
        packageName = answer || suggested;
      } else {
        packageName = suggested;
      }
    }
  }

  const pm = pkgFromUserAgent(env.npm_config_user_agent?.trim())?.name || "npm";
  let immediate: boolean;
  if (args.immediate !== undefined) {
    immediate = args.immediate;
  } else if (interactive) {
    const answer = await prompts.confirm({ message: `Install with ${pm} and start now?`, initialValue: false });
    if (prompts.isCancel(answer)) cancelled();
    immediate = answer;
  } else {
    immediate = false;
  }

  const files = prepareScaffold(packageName);
  if (overwrite === "yes") emptyDir(root);
  prompts.log.step(`Scaffolding project in ${root}...`);
  writeScaffold(root, files);

  const spawn = (cmd: string[]) =>
    spawnSync(cmd[0]!, cmd.slice(1), {
      cwd: root,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });

  if (!immediate) {
    prompts.outro(nextStepsMessage(cwd, root, pm, scratch));
    return;
  }

  prompts.log.step(`Installing dependencies with ${pm}...`);
  const install = installCommand(pm);
  const installResult = spawn(install);
  if (installResult.error) {
    throw new Error(`create-solidraw: could not run ${install.join(" ")}: ${installResult.error.message}`);
  }
  if (installResult.status !== 0) {
    if (typeof installResult.status === "number") {
      throw new Error(`create-solidraw: ${install.join(" ")} exited with code ${installResult.status}`);
    }
    throw new Error(`create-solidraw: ${install.join(" ")} was terminated by ${installResult.signal}`);
  }

  prompts.log.step("Starting dev server...");
  const dev = runCommand(pm, "dev");
  const devResult = spawn(dev);
  if (devResult.error) {
    throw new Error(`create-solidraw: could not run ${dev.join(" ")}: ${devResult.error.message}`);
  }
  if (typeof devResult.status === "number" && devResult.status !== 0) {
    throw new Error(`create-solidraw: ${dev.join(" ")} exited with code ${devResult.status}`);
  }
}
