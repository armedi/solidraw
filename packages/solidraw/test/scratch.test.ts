import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SCRATCHPAD_INIT_COMMAND,
  assertScratchpadInitialized,
  isScratchpadInitialized,
  scratchpadDir,
} from "../src/scratch.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-scratch-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

describe("scratchpad", () => {
  it("resolves the fixed path under the given home directory", () => {
    expect(scratchpadDir("/home/ada")).toBe(path.join("/home/ada", ".solidraw", "scratchpad"));
    expect(SCRATCHPAD_INIT_COMMAND).toBe("npm create solidraw@latest -- --scratch");
  });

  it("needs both the directory and package.json", () => {
    const home = tempDir();
    const scratch = scratchpadDir(home);
    expect(isScratchpadInitialized(scratch)).toBe(false);

    mkdirSync(scratch, { recursive: true });
    expect(isScratchpadInitialized(scratch)).toBe(false);

    writeFileSync(path.join(scratch, "package.json"), "{}");
    expect(isScratchpadInitialized(scratch)).toBe(true);
  });

  it("fails fast with the setup command instead of creating anything", () => {
    const home = tempDir();
    const scratch = scratchpadDir(home);
    expect(() => assertScratchpadInitialized(scratch)).toThrow(scratch);
    expect(() => assertScratchpadInitialized(scratch)).toThrow("~/.solidraw/scratchpad");
    expect(() => assertScratchpadInitialized(scratch)).toThrow(SCRATCHPAD_INIT_COMMAND);
    // Still uninitialized: validation never scaffolds.
    expect(isScratchpadInitialized(scratch)).toBe(false);
  });
});
