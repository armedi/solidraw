/**
 * The global scratchpad: one SoliDraw project at a fixed path under the user's
 * home directory, used when there is no local project or the user asks for a
 * throwaway diagram. Node builtins only, so the light CLI paths stay light.
 */
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Initialize (or reset) the scratchpad with the project initializer. */
export const SCRATCHPAD_INIT_COMMAND = "npm create solidraw@latest -- --scratch";

/** Fixed location of the scratchpad project. */
export function scratchpadDir(homedir: string = os.homedir()): string {
  return path.join(homedir, ".solidraw", "scratchpad");
}

function isDirectory(dir: string): boolean {
  return statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

/** True when the directory and its `package.json` both exist. */
export function isScratchpadInitialized(dir: string = scratchpadDir()): boolean {
  return isDirectory(dir) && isFile(path.join(dir, "package.json"));
}

/**
 * Fail fast when the scratchpad was never scaffolded. Never runs the
 * initializer implicitly: the CLI requires an explicit `--scratch` plus a
 * documented setup command, so a typo cannot scaffold a project by surprise.
 */
export function assertScratchpadInitialized(dir: string = scratchpadDir()): void {
  if (isScratchpadInitialized(dir)) return;
  throw new Error(
    `solidraw: the scratchpad at ${dir} (~/.solidraw/scratchpad) is not initialized. ` +
      `Run \`${SCRATCHPAD_INIT_COMMAND}\` to create it.`,
  );
}
