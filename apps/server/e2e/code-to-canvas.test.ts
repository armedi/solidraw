import { chromium, type Browser, type Page } from "npm:playwright@1.52.0";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sceneEntryPath } from "../scene-entry.ts";
import { startPreviewDevServer, stopPreviewDevServer } from "../preview-dev.ts";

const repoRoot = "/workspace";
const projectRoot = join(repoRoot, "examples/basic");
const appTsx = sceneEntryPath(projectRoot);

async function firstRectX(page: Page): Promise<number | null> {
  return await page.evaluate(() => {
    const ed = (window as unknown as {
      __solidrawEditor: { getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }> };
    }).__solidrawEditor;
    const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "rect");
    return rect?.x ?? null;
  });
}

async function withPreview(
  fn: (ctx: { page: Page; url: string }) => Promise<void>,
) {
  const dev = await startPreviewDevServer(projectRoot, repoRoot);
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const url = `${dev.url}/preview.html`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForFunction(
      () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
      { timeout: 60_000 },
    );
    await fn({ page, url });
  } finally {
    if (browser) await browser.close();
    await stopPreviewDevServer(dev);
  }
}

Deno.test({
  name: "e2e: editing App.tsx updates canvas rect x after HMR",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const original = await readFile(appTsx, "utf8");
  try {
    await withPreview(async ({ page }) => {
      const before = await firstRectX(page);
      if (before == null) throw new Error("no rect on canvas");

      const targetX = before === 199.99 ? 188.5 : 199.99;
      const edited = original.replace(/x=\{[\d.]+\}/, `x={${targetX}}`);
      if (edited === original) throw new Error("failed to patch App.tsx for test");
      await writeFile(appTsx, edited);

      await page.waitForFunction(
        (expected) => {
          const ed = (window as unknown as {
            __solidrawEditor: { getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }> };
          }).__solidrawEditor;
          const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawTag === "rect");
          return rect != null && Math.abs(rect.x - expected) < 0.05;
        },
        targetX,
        { timeout: 15_000 },
      );
    });
  } finally {
    await writeFile(appTsx, original);
  }
});
