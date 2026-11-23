import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { startExportServer } from "../src/export-server.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE = path.join(REPO, "examples/basic");
const TIMEOUT = 30_000;

/**
 * A plugin that pauses a transform after Vite loaded the (old) bytes, so the
 * test can edit the file and refresh while that transform is in flight.
 */
const race = vi.hoisted(() => {
  let markStarted!: () => void;
  let release!: () => void;
  return {
    armed: false,
    target: "",
    started: new Promise<void>((resolve) => {
      markStarted = resolve;
    }),
    gate: new Promise<void>((resolve) => {
      release = resolve;
    }),
    markStarted: () => markStarted(),
    release: () => release(),
  };
});

vi.mock("vite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vite")>();
  const hold = {
    name: "solidraw:test-race",
    async transform(_code: string, id: string) {
      if (!race.armed || !id.endsWith(race.target)) return null;
      race.armed = false;
      race.markStarted();
      await race.gate;
      return null;
    },
  };
  return {
    ...actual,
    createServer: (config: Record<string, unknown>) =>
      actual.createServer({ ...config, plugins: [...((config.plugins as unknown[]) ?? []), hold] } as never),
  };
});

function createProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-race-"));
  cpSync(EXAMPLE, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules"),
  });
  symlinkSync(path.join(EXAMPLE, "node_modules"), path.join(dir, "node_modules"), "dir");
  return dir;
}

describe("export server refresh race", () => {
  it(
    "does not let a transform that started before an edit repopulate the cache",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      const badge = path.join(project, "components/Badge.tsx");
      const server = await startExportServer(project);
      try {
        race.armed = true;
        race.target = "components/Badge.tsx";
        const inFlight = fetch(`${server.url}/components/Badge.tsx`).then((response) => response.text());
        // The transform is paused with the pre-edit bytes already loaded.
        await race.started;

        writeFileSync(badge, readFileSync(badge, "utf8").replace("x={420}", "x={423}"));
        expect(server.refresh().invalidated).toContain("components/Badge.tsx");

        race.release();
        const stale = await inFlight;
        expect(stale).toContain("420");
        // The stale transform completed after the barrier, so the next request
        // must transform the edited bytes instead of serving its cached result.
        const fresh = await fetch(`${server.url}/components/Badge.tsx`).then((response) => response.text());
        expect(fresh).toContain("423");
      } finally {
        await server.close();
        rmSync(project, { recursive: true, force: true });
      }
    },
  );
});
