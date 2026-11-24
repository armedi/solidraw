import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as prompts from "@clack/prompts";
import type { InitArgs } from "./args.js";

export const DEFAULT_TARGET_DIR = "solidraw-project";
/** pack.mjs strips devDependencies from the published package.json, so the TypeScript range is baked in here. */
export const TYPESCRIPT_VERSION = "^5.9.3";
const TEMPLATE_DIR = fileURLToPath(new URL("../template/", import.meta.url));
const RENAME_FILES: Record<string, string> = { _gitignore: ".gitignore" };

export type ScaffoldFile = { path: string; contents: string };

type CliManifest = { version: string; solidVersion: string };

function readCliManifest(): CliManifest {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version?: unknown;
    peerDependencies?: Record<string, string>;
  };
  const version = typeof pkg.version === "string" && pkg.version !== "" ? pkg.version : undefined;
  if (version === undefined) {
    throw new Error("solidraw init: could not read the solidraw version from package.json");
  }
  const solidVersion = pkg.peerDependencies?.["solid-js"];
  if (solidVersion === undefined || solidVersion === "") {
    throw new Error('solidraw init: could not read the "solid-js" peer dependency from package.json');
  }
  return { version, solidVersion };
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

export function nextStepsMessage(cwd: string, root: string, pm: string): string {
  let message = "Done. Now run:\n";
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

function scaffoldPackageJson(contents: string, packageName: string, manifest: CliManifest): string {
  const pkg = JSON.parse(contents) as {
    name?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  pkg.name = packageName;
  pkg.dependencies = { ...pkg.dependencies, "solid-js": manifest.solidVersion };
  pkg.devDependencies = {
    ...pkg.devDependencies,
    solidraw: `^${manifest.version}`,
    typescript: TYPESCRIPT_VERSION,
  };
  return JSON.stringify(pkg, null, 2) + "\n";
}

export function prepareScaffold(packageName: string): ScaffoldFile[] {
  const manifest = readCliManifest();
  const files: ScaffoldFile[] = [];
  readTemplateFiles(TEMPLATE_DIR, "", files);
  for (const file of files) {
    if (file.path === "package.json") {
      file.contents = scaffoldPackageJson(file.contents, packageName, manifest);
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
  /** Environment for CI/user-agent detection and for the spawned install/dev (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Overrides process.stdin.isTTY for interactivity detection. */
  stdinIsTTY?: boolean;
};

export async function runInit(args: InitArgs, ctx: InitContext = {}): Promise<void> {
  const cwd = ctx.cwd ?? process.cwd();
  const env = ctx.env ?? process.env;
  const interactive = args.interactive ?? ((ctx.stdinIsTTY ?? process.stdin.isTTY) === true && !env.CI);

  const cancel = (): void => {
    prompts.cancel("Operation cancelled");
  };

  let targetDir = args.dir === undefined ? "" : formatTargetDir(args.dir);
  if (targetDir === "") {
    if (interactive) {
      const answer = await prompts.text({
        message: "Project name:",
        defaultValue: DEFAULT_TARGET_DIR,
        placeholder: DEFAULT_TARGET_DIR,
        validate: (value) => (!value || formatTargetDir(value).length > 0 ? undefined : "Invalid project name"),
      });
      if (prompts.isCancel(answer)) {
        cancel();
        return;
      }
      targetDir = formatTargetDir(answer) || DEFAULT_TARGET_DIR;
    } else {
      targetDir = DEFAULT_TARGET_DIR;
    }
  }
  const root = path.resolve(cwd, targetDir);

  if (existsSync(root) && !statSync(root).isDirectory()) {
    throw new Error(`solidraw init: ${targetDir} exists and is not a directory`);
  }

  let overwrite: "yes" | "ignore" | undefined;
  if (!isEmptyDir(root)) {
    const isCwd = root === path.resolve(cwd);
    const where = isCwd ? "current directory" : `target directory "${targetDir}"`;
    if (args.overwrite === true) {
      overwrite = "yes";
    } else if (args.overwrite === false || !interactive) {
      throw new Error(
        `solidraw init: ${where} is not empty. Pass --overwrite to remove its files (.git is kept), or choose another directory.`,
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
      if (prompts.isCancel(answer) || answer === "no") {
        cancel();
        return;
      }
      overwrite = answer;
    }
  }

  const candidate = path.basename(root);
  let packageName: string;
  if (isValidPackageName(candidate)) {
    packageName = candidate;
  } else {
    const suggestedName = toValidPackageName(candidate);
    const suggested = isValidPackageName(suggestedName) ? suggestedName : DEFAULT_TARGET_DIR;
    if (interactive) {
      const answer = await prompts.text({
        message: "Package name:",
        defaultValue: suggested,
        placeholder: suggested,
        validate: (value) => (!value || isValidPackageName(value) ? undefined : "Invalid package.json name"),
      });
      if (prompts.isCancel(answer)) {
        cancel();
        return;
      }
      packageName = answer || suggested;
    } else {
      packageName = suggested;
    }
  }

  const pm = pkgFromUserAgent(env.npm_config_user_agent?.trim())?.name || "npm";
  let immediate: boolean;
  if (args.immediate !== undefined) {
    immediate = args.immediate;
  } else if (interactive) {
    const answer = await prompts.confirm({ message: `Install with ${pm} and start now?`, initialValue: false });
    if (prompts.isCancel(answer)) {
      cancel();
      return;
    }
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
    prompts.outro(nextStepsMessage(cwd, root, pm));
    return;
  }

  prompts.log.step(`Installing dependencies with ${pm}...`);
  const install = installCommand(pm);
  const installResult = spawn(install);
  if (installResult.error) {
    throw new Error(`solidraw init: could not run ${install.join(" ")}: ${installResult.error.message}`);
  }
  if (installResult.status !== 0) {
    if (typeof installResult.status === "number") {
      throw new Error(`solidraw init: ${install.join(" ")} exited with code ${installResult.status}`);
    }
    throw new Error(`solidraw init: ${install.join(" ")} was terminated by ${installResult.signal}`);
  }

  prompts.log.step("Starting dev server...");
  const dev = runCommand(pm, "dev");
  const devResult = spawn(dev);
  if (devResult.error) {
    throw new Error(`solidraw init: could not run ${dev.join(" ")}: ${devResult.error.message}`);
  }
  if (typeof devResult.status === "number" && devResult.status !== 0) {
    throw new Error(`solidraw init: ${dev.join(" ")} exited with code ${devResult.status}`);
  }
}
