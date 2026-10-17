import { expect, test } from "@playwright/test";
import path from "node:path";
import { ARTIFACTS, openEditor } from "./helpers.ts";

test("tldraw UI text uses the Inter UI font with files loaded", async ({ page }) => {
  await openEditor(page);

  await page.waitForSelector(".tl-frame-label");
  await page.waitForSelector(".tlui-layout");

  const fontInfo = await page.evaluate(async () => {
    const container = document.querySelector(".tl-container");
    const frameLabel = document.querySelector(".tl-frame-label");
    const menuLabel = document.querySelector(".tlui-button__label");
    if (!container || !frameLabel) throw new Error("Missing tldraw UI nodes");

    const uiFontVar = getComputedStyle(container).getPropertyValue("--tl-font-ui").trim();
    const frameFamily = getComputedStyle(frameLabel).fontFamily;
    const menuFamily = menuLabel ? getComputedStyle(menuLabel).fontFamily : frameFamily;

    await document.fonts.ready;

    return {
      uiFontVar,
      frameFamily,
      menuFamily,
      interLoaded: document.fonts.check("500 12px Inter"),
      interBoldLoaded: document.fonts.check("700 12px Inter"),
    };
  });

  expect(fontInfo.uiFontVar).toMatch(/Inter/);
  expect(fontInfo.frameFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.menuFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.interLoaded).toBe(true);
  expect(fontInfo.interBoldLoaded).toBe(true);

  await page.screenshot({ path: path.join(ARTIFACTS, "fonts-after-frame-ui.png"), fullPage: true });
});
