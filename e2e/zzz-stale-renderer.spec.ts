import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerExampleIsolation } from "./example-isolation.ts";
import { openEditor, shapes } from "./helpers.ts";

registerExampleIsolation();

const RENDERER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../packages/vite-plugin-solidraw/dist/renderer.js",
);
const BACKUP = `${RENDERER}.e2e-backup`;

test.describe.serial("stale dist vs fresh renderer (signal batch)", () => {
  const restoreRenderer = () => {
    if (fs.existsSync(BACKUP)) {
      fs.copyFileSync(BACKUP, RENDERER);
      fs.unlinkSync(BACKUP);
    }
  };

  test.afterEach(() => restoreRenderer());
  test.afterAll(() => restoreRenderer());

  test("fresh dist: Counter ticks (baseline for stale comparison)", async ({ page }) => {
    await openEditor(page);
    const key = "src/Counter.tsx#0";
    await expect.poll(async () => {
      const t = (await shapes(page))[key]?.text ?? "";
      return Number(t.replace("Tick ", "")) >= 2;
    }, { timeout: 15_000 }).toBe(true);
  });

  test("stale dist: disabling signal scheduleBatch freezes Counter text", async ({ page }) => {
    expect(fs.existsSync(RENDERER)).toBe(true);
    fs.copyFileSync(RENDERER, BACKUP);
    let src = fs.readFileSync(RENDERER, "utf8");
    src = src.replace(
      "function scheduleBatch(reason) {",
      'function scheduleBatch(reason) { if (reason === "signal") return;',
    );
    fs.writeFileSync(RENDERER, src);

    await page.reload();
    await openEditor(page);
    const key = "src/Counter.tsx#0";
    const t0 = (await shapes(page))[key]?.text ?? "";
    expect(t0).toMatch(/^Tick \d+$/);
    await page.waitForTimeout(2500);
    const t1 = (await shapes(page))[key]?.text ?? "";
    expect(t1).toBe(t0);
  });
});
