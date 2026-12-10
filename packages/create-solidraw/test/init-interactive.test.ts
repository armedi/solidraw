import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancel, confirm, intro, select, text } from "@clack/prompts";
import { CancelledError, runInit } from "../src/init.ts";

const { CANCEL } = vi.hoisted(() => ({ CANCEL: Symbol("cancel") }));

vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...actual,
    intro: vi.fn(),
    cancel: vi.fn(),
    text: vi.fn(),
    select: vi.fn(),
    confirm: vi.fn(),
    isCancel: (v: unknown) => v === CANCEL,
  };
});

let cwd: string;

function captureStdout(): () => string {
  const chunks: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);
  return () => stripVTControlCharacters(chunks.join(""));
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function makeNonEmptyTarget(withGit = false): string {
  const root = path.join(cwd, "taken");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "stale.txt"), "stale");
  if (withGit) {
    mkdirSync(path.join(root, ".git"), { recursive: true });
    writeFileSync(path.join(root, ".git/HEAD"), "ref: refs/heads/main\n");
  }
  return root;
}

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "create-solidraw-"));
  vi.mocked(intro).mockReset();
  vi.mocked(cancel).mockReset();
  vi.mocked(text).mockReset().mockResolvedValue("");
  vi.mocked(select).mockReset().mockResolvedValue("ignore");
  vi.mocked(confirm).mockReset().mockResolvedValue(false);
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("interactive prompts", () => {
  it("opens the rail before prompting, then scaffolds and offers the next steps", async () => {
    vi.mocked(text).mockResolvedValue("drawing/");
    const output = captureStdout();

    await runInit({ interactive: true }, { cwd, env: {} });

    expect(intro).toHaveBeenCalledWith("create-solidraw");
    expect(vi.mocked(intro).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(text).mock.invocationCallOrder[0]!,
    );
    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Project directory:", defaultValue: ".solidraw" }),
    );
    expect(existsSync(path.join(cwd, "drawing", "package.json"))).toBe(true);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Install with npm and start now?", initialValue: false }),
    );
    expect(output()).toContain("Done. Now run:");
  });

  it("reports a cancellation when the project name prompt is cancelled", async () => {
    vi.mocked(text).mockResolvedValue(CANCEL);
    captureStdout();

    await expect(runInit({ interactive: true }, { cwd, env: {} })).rejects.toBeInstanceOf(CancelledError);

    expect(readdirSync(cwd)).toEqual([]);
    expect(select).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith("Operation cancelled");
  });

  it("offers the three overwrite choices and keeps existing files when ignored", async () => {
    const root = makeNonEmptyTarget();
    vi.mocked(select).mockResolvedValue("ignore");
    captureStdout();

    await runInit({ dir: "taken", interactive: true }, { cwd, env: {} });

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        options: [
          { label: "Cancel operation", value: "no" },
          { label: "Remove existing files and continue", value: "yes" },
          { label: "Ignore files and continue", value: "ignore" },
        ],
      }),
    );
    expect(readFileSync(path.join(root, "stale.txt"), "utf8")).toBe("stale");
    expect(readJson(path.join(root, "package.json")).name).toBe("taken");
  });

  it("treats the overwrite prompt's Cancel operation as cancelled", async () => {
    const root = makeNonEmptyTarget();
    vi.mocked(select).mockResolvedValue("no");
    captureStdout();

    await expect(runInit({ dir: "taken", interactive: true }, { cwd, env: {} })).rejects.toBeInstanceOf(
      CancelledError,
    );

    expect(cancel).toHaveBeenCalledWith("Operation cancelled");
    expect(readFileSync(path.join(root, "stale.txt"), "utf8")).toBe("stale");
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
  });

  it("removes existing files when asked and keeps .git", async () => {
    const root = makeNonEmptyTarget(true);
    vi.mocked(select).mockResolvedValue("yes");
    captureStdout();

    await runInit({ dir: "taken", interactive: true }, { cwd, env: {} });

    expect(existsSync(path.join(root, "stale.txt"))).toBe(false);
    expect(readFileSync(path.join(root, ".git/HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readJson(path.join(root, "package.json")).name).toBe("taken");
  });

  it("does not remove anything before every prompt is answered", async () => {
    const root = makeNonEmptyTarget();
    vi.mocked(select).mockResolvedValue("yes");
    vi.mocked(confirm).mockResolvedValue(CANCEL);
    captureStdout();

    await expect(runInit({ dir: "taken", interactive: true }, { cwd, env: {} })).rejects.toBeInstanceOf(
      CancelledError,
    );

    expect(cancel).toHaveBeenCalledWith("Operation cancelled");
    expect(readFileSync(path.join(root, "stale.txt"), "utf8")).toBe("stale");
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
  });

  it("asks for a package name when the directory is not a valid one", async () => {
    vi.mocked(text).mockResolvedValue("custom-name");
    captureStdout();

    await runInit({ dir: "My Drawing", interactive: true }, { cwd, env: {} });

    expect(text).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Package name:", defaultValue: "my-drawing" }),
    );
    expect(readJson(path.join(cwd, "My Drawing", "package.json")).name).toBe("custom-name");
  });

  it("skips the package name prompt for a valid directory name", async () => {
    captureStdout();

    await runInit({ dir: "my-app", interactive: true }, { cwd, env: {} });

    expect(text).not.toHaveBeenCalled();
    expect(readJson(path.join(cwd, "my-app", "package.json")).name).toBe("my-app");
  });

  it("does not ask about overwriting or installing when both flags are given", async () => {
    makeNonEmptyTarget();
    captureStdout();

    await runInit(
      { dir: "taken", overwrite: true, immediate: false, interactive: true },
      { cwd, env: {} },
    );

    expect(select).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(readJson(path.join(cwd, "taken", "package.json")).name).toBe("taken");
  });
  it("skips the directory and package-name prompts for --scratch but still offers install", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "create-solidraw-home-"));
    captureStdout();

    await runInit({ scratch: true, interactive: true }, { cwd, homedir: home, env: {} });

    expect(text).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Install with npm and start now?", initialValue: false }),
    );
    expect(readJson(path.join(home, ".solidraw", "scratchpad", "package.json")).name).toBe("solidraw-scratchpad");
    rmSync(home, { recursive: true, force: true });
  });
});

describe("interactivity detection", () => {
  it("stays non-interactive in CI even on a TTY", async () => {
    captureStdout();

    await runInit({}, { cwd, stdinIsTTY: true, env: { CI: "1" } });

    expect(text).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(path.join(cwd, ".solidraw", "package.json"))).toBe(true);
  });

  it("accepts the default directory without a second naming prompt when --interactive wins over CI", async () => {
    captureStdout();

    await runInit({ interactive: true }, { cwd, env: { CI: "1" } });

    expect(text).toHaveBeenCalledTimes(1);
    expect(readJson(path.join(cwd, ".solidraw", "package.json")).name).toBe("solidraw-canvas");
    expect(confirm).toHaveBeenCalled();
  });

  it("stays non-interactive with --no-interactive on a TTY", async () => {
    captureStdout();

    await runInit({ interactive: false }, { cwd, stdinIsTTY: true, env: {} });

    expect(text).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(existsSync(path.join(cwd, ".solidraw", "package.json"))).toBe(true);
  });
});
