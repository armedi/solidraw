import { chromium } from "npm:playwright@1.52.0";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sceneEntryPath } from "../scene-entry.ts";
import { startPreviewDevServer, stopPreviewDevServer } from "../preview-dev.ts";

const repoRoot = "/workspace";
const projectRoot = join(repoRoot, "examples/basic");
const appTsx = sceneEntryPath(projectRoot);
const outDir = "/opt/cursor/artifacts";

const original = await readFile(appTsx, "utf8");
const dev = await startPreviewDevServer(projectRoot, repoRoot);
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.setViewportSize({ width: 1280, height: 800 });
await page.goto(`${dev.url}/preview.html`, { waitUntil: "networkidle", timeout: 60_000 });
await page.waitForFunction(() => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor, {
  timeout: 60_000,
});
await page.waitForTimeout(800);
await page.screenshot({ path: `${outDir}/canvas-before-edit.png` });

const edited = original.replace(/x=\{84\.91\}/, "x={240}").replace(/Hello SoliDraw/, "Hello Sync");
await writeFile(appTsx, edited);
await page.waitForFunction(
  () => {
    const ed = (window as unknown as {
      __solidrawEditor: { getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }> };
    }).__solidrawEditor;
    const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "rect");
    return rect != null && rect.x > 200;
  },
  { timeout: 15_000 },
);
await page.waitForTimeout(500);
await page.screenshot({ path: `${outDir}/canvas-after-edit.png` });

await writeFile(appTsx, original);
await browser.close();
await stopPreviewDevServer(dev);
console.log("saved canvas-before-edit.png and canvas-after-edit.png");
