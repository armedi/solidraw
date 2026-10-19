import { expect, test } from "@playwright/test";
import path from "node:path";
import { ARTIFACTS, openEditor } from "./helpers.ts";

const BUNDLED_WOFF = [
  "/__solidraw/ui-font/inter-latin-500-normal.woff2",
  "/__solidraw/ui-font/inter-latin-700-normal.woff2",
];

test("tldraw UI text uses bundled Inter webfonts (not system fallback)", async ({ page }) => {
  const fontResponses: { url: string; status: number; contentType: string | null }[] = [];
  page.on("response", (response) => {
    const url = response.url();
    if (!url.includes("/__solidraw/ui-font/") || !url.includes(".woff2")) return;
    fontResponses.push({
      url,
      status: response.status(),
      contentType: response.headers()["content-type"] ?? null,
    });
  });

  await openEditor(page);

  await page.waitForSelector(".tl-frame-label");
  await page.waitForSelector(".tlui-layout");

  await page.evaluate(async () => {
    await document.fonts.load('500 12px "Inter"');
    await document.fonts.load('700 12px "Inter"');
    await document.fonts.ready;
  });

  for (const suffix of BUNDLED_WOFF) {
    const probe = await page.request.get(suffix);
    expect(probe.status(), `direct fetch ${suffix}`).toBeGreaterThanOrEqual(200);
    expect(probe.status()).toBeLessThan(400);
    expect(probe.headers()["content-type"] ?? "").toMatch(/font\/woff2/i);
  }

  const fontInfo = await page.evaluate(async () => {
    const container = document.querySelector(".tl-container");
    const frameLabel = document.querySelector(".tl-frame-label");
    const menuLabel = document.querySelector(".tlui-button__label");
    if (!container || !frameLabel) throw new Error("Missing tldraw UI nodes");

    const uiFontVar = getComputedStyle(container).getPropertyValue("--tl-font-ui").trim();
    const frameFamily = getComputedStyle(frameLabel).fontFamily;
    const menuFamily = menuLabel ? getComputedStyle(menuLabel).fontFamily : frameFamily;

    await document.fonts.ready;

    const interFaces = [...document.fonts].filter((f) => f.family.replace(/"/g, "") === "Inter");
    const loadedBundled = interFaces.filter(
      (f) => f.status === "loaded" && (f.weight === "500" || f.weight === "700"),
    );

    return {
      uiFontVar,
      frameFamily,
      menuFamily,
      interLoaded500: document.fonts.check('500 12px "Inter"'),
      interLoaded700: document.fonts.check('700 12px "Inter"'),
      loadedBundledCount: loadedBundled.length,
      loadedBundledWeights: loadedBundled.map((f) => f.weight).sort(),
    };
  });

  expect(fontInfo.uiFontVar).toMatch(/Inter/);
  expect(fontInfo.frameFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.menuFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.interLoaded500).toBe(true);
  expect(fontInfo.interLoaded700).toBe(true);
  expect(fontInfo.loadedBundledCount).toBeGreaterThanOrEqual(2);
  expect(fontInfo.loadedBundledWeights).toEqual(expect.arrayContaining(["500", "700"]));

  expect(
    fontResponses.some(
      (r) => r.url.includes("inter-latin-500-normal.woff2") && r.status >= 200 && r.status < 400,
    ),
  ).toBe(true);
  expect(
    fontResponses.some(
      (r) => r.url.includes("inter-latin-700-normal.woff2") && r.status >= 200 && r.status < 400,
    ),
  ).toBe(true);

  await page.screenshot({ path: path.join(ARTIFACTS, "fonts-after-frame-ui.png"), fullPage: true });
});
