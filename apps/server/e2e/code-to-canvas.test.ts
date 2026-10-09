import { chromium, type Browser, type Page } from "npm:playwright@1.52.0";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sceneEntryPath } from "../scene-entry.ts";
import { startPreviewDevServer, stopPreviewDevServer } from "../preview-dev.ts";
import { scaffoldE2eProject, type E2eProjectPaths } from "./fixtures/scaffold.ts";

const repoRoot = "/workspace";

async function rectXByStableId(page: Page, stableId: string): Promise<number | null> {
  return await page.evaluate((id) => {
    const ed = (window as unknown as {
      __solidrawEditor: {
        getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
      };
    }).__solidrawEditor;
    const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === id);
    return rect?.x ?? null;
  }, stableId);
}

async function withPreviewProject(
  projectRoot: string,
  fn: (ctx: { page: Page; url: string; paths: E2eProjectPaths }) => Promise<void>,
) {
  const dev = await startPreviewDevServer(projectRoot, repoRoot);
  let browser: Browser | null = null;
  const paths: E2eProjectPaths = {
    root: projectRoot,
    appTsx: sceneEntryPath(projectRoot),
    childTsx: join(projectRoot, "src", "SceneRect.tsx"),
    unrelatedTsx: join(projectRoot, "src", "UnusedPanel.tsx"),
  };
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const url = `${dev.url}/preview.html`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForFunction(
      () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
      { timeout: 60_000 },
    );
    await fn({ page, url, paths });
  } finally {
    if (browser) await browser.close();
    await stopPreviewDevServer(dev);
  }
}

async function waitForRectX(page: Page, stableId: string, expected: number) {
  await page.waitForFunction(
    ({ id, x }) => {
      const ed = (window as unknown as {
        __solidrawEditor: {
          getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
        };
      }).__solidrawEditor;
      return ed.getCurrentPageShapes().some(
        (s) => s.meta?.solidrawStableId === id && Math.abs(s.x - x) < 0.05,
      );
    },
    { id: stableId, x: expected },
    { timeout: 15_000 },
  );
}

Deno.test({
  name: "e2e: App.tsx edit in temp project folder updates canvas",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const appOriginal = await readFile(paths.appTsx, "utf8");
      await writeFile(paths.appTsx, appOriginal.replace(/x=\{10\}/, "x={77}"));
      await waitForRectX(page, "e2e-app-rect", 77);
      await writeFile(paths.appTsx, appOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

Deno.test({
  name: "e2e: imported child component edit updates canvas",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const childOriginal = await readFile(paths.childTsx, "utf8");
      await writeFile(paths.childTsx, childOriginal.replace(/x=\{42\}/, "x={88}"));
      await waitForRectX(page, "e2e-child-rect", 88);
      await writeFile(paths.childTsx, childOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

Deno.test({
  name: "e2e: unrelated project file edit does not remount scene",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const before = await rectXByStableId(page, "e2e-child-rect");
      if (before == null) throw new Error("no child rect on canvas");

      const unrelatedOriginal = await readFile(paths.unrelatedTsx, "utf8");
      await writeFile(
        paths.unrelatedTsx,
        unrelatedOriginal.replace(/x=\{999\}/, "x={1}"),
      );
      await page.waitForTimeout(2500);
      const after = await rectXByStableId(page, "e2e-child-rect");
      expectClose(after!, before);
      await writeFile(paths.unrelatedTsx, unrelatedOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

function expectClose(a: number, b: number) {
  if (Math.abs(a - b) > 0.05) {
    throw new Error(`expected ${a} ≈ ${b}`);
  }
}

function watchFileChanges(path: string): { count: () => number; stop: () => void } {
  let n = 0;
  const w = watch(path, () => {
    n++;
  });
  return { count: () => n, stop: () => w.close() };
}

async function readSyncMetrics(page: Page) {
  return await page.evaluate(() => {
    const fn = (window as unknown as { __solidrawSyncMetrics?: () => Record<string, number> })
      .__solidrawSyncMetrics;
    return fn?.() ?? { remountCount: -1, reconcileCount: -1, sceneChangeEvents: -1 };
  });
}

Deno.test({
  name: "e2e: one edit settles to a single remount/reconcile (no loop)",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-loop-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      await page.waitForTimeout(500);
      await page.evaluate(() => {
        (window as unknown as { __solidrawResetSyncMetrics?: () => void }).__solidrawResetSyncMetrics?.();
      });

      const watcher = watchFileChanges(paths.childTsx);
      const childOriginal = await readFile(paths.childTsx, "utf8");
      await writeFile(paths.childTsx, childOriginal.replace(/x=\{42\}/, "x={120}"));
      await waitForRectX(page, "e2e-child-rect", 120);
      await page.waitForTimeout(3000);

      const metrics = await readSyncMetrics(page);
      if (metrics.remountCount !== 1) {
        throw new Error(`expected 1 remount, got ${metrics.remountCount}`);
      }
      if (metrics.sceneChangeEvents !== 1) {
        throw new Error(`expected 1 scene-change event, got ${metrics.sceneChangeEvents}`);
      }
      if (metrics.reconcileCount !== 1) {
        throw new Error(`expected 1 reconcile after reset, got ${metrics.reconcileCount}`);
      }
      const fileEvents = watcher.count();
      watcher.stop();
      if (fileEvents > 8) {
        throw new Error(`fs change storm on child file (${fileEvents} events) — likely write loop`);
      }

      await writeFile(paths.childTsx, childOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
