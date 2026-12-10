import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExportArgs } from "../src/args.ts";
import { runExportCommand } from "../src/export-daemon-client.ts";
import { startServer } from "../src/server.ts";
import { scratchpadDir } from "../src/scratch.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-open-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

function projectWithPages(): string {
  const dir = tempDir();
  mkdirSync(path.join(dir, "pages"));
  writeFileSync(
    path.join(dir, "pages", "alpha.tsx"),
    '/** @solidraw-page-id solidraw-alpha */\nexport const name = "Alpha";\nexport default function Page() { return null; }\n',
  );
  writeFileSync(
    path.join(dir, "pages", "beta.tsx"),
    '/** @solidraw-page-id solidraw-beta */\nexport const name = "Beta";\nexport default function Page() { return null; }\n',
  );
  return dir;
}

describe("open --page", () => {
  it("rejects an unknown selector before starting Vite, with export's suggestions", async () => {
    const dir = projectWithPages();
    await expect(startServer({ dir, page: "missing", open: false })).rejects.toThrow(/"missing" not found/);
    await expect(startServer({ dir, page: "missing", open: false })).rejects.toThrow(/Try: alpha, beta/);
  });

  it("reports an out-of-range index and an empty page list", async () => {
    const dir = projectWithPages();
    await expect(startServer({ dir, page: "9", open: false })).rejects.toThrow(/out of range/);

    const empty = tempDir();
    mkdirSync(path.join(empty, "pages"));
    await expect(startServer({ dir: empty, page: "anything", open: false })).rejects.toThrow(
      /no pages found in the project/,
    );
  });

  it("validates --scratch before touching Vite", async () => {
    const home = tempDir();
    // `scratchpadDir(home)` does not exist yet.
    const scratch = scratchpadDir(home);
    await expect(startServer({ dir: scratch, scratch: true, page: "anything", open: false })).rejects.toThrow(
      /~\/\.solidraw\/scratchpad.*not initialized/s,
    );
  });
});

describe("export --scratch", () => {
  const exportArgs = (dir: string): ExportArgs => ({
    command: "export",
    dir,
    scratch: true,
    pages: [],
    elements: [],
    split: "page",
    format: "png",
    transparent: false,
    padding: 32,
    scale: 1,
    dark: false,
    daemon: false,
  });

  it("fails fast when the scratchpad is uninitialized", async () => {
    const home = tempDir();
    await expect(runExportCommand(exportArgs(scratchpadDir(home)))).rejects.toThrow(
      /~\/\.solidraw\/scratchpad.*not initialized.*npm create solidraw@latest -- --scratch/s,
    );
  });
});
