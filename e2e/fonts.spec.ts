import { expect, test } from "@playwright/test";
import { openEditor } from "./helpers.ts";

const BUNDLED_WOFF = [
  "/__solidraw/ui-font/inter-latin-400-normal.woff2",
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

  const interWoffDuringLoad = page.waitForResponse(
    (r) => r.url().includes("/__solidraw/ui-font/inter-latin-") && r.url().includes(".woff2"),
    { timeout: 30_000 },
  );

  await Promise.all([openEditor(page), interWoffDuringLoad]);

  await page.waitForSelector(".tl-frame-label");
  await page.waitForSelector(".tlui-layout");

  for (const suffix of BUNDLED_WOFF) {
    const probe = await page.request.get(suffix);
    expect(probe.status(), `direct fetch ${suffix}`).toBeGreaterThanOrEqual(200);
    expect(probe.status()).toBeLessThan(400);
    expect(probe.headers()["content-type"] ?? "").toMatch(/font\/woff2/i);
  }

  const fontInfo = await page.evaluate(async () => {
    const container = document.querySelector(".tl-container");
    const frameLabel = document.querySelector(".tl-frame-label");
    const uiLayout = document.querySelector(".tlui-layout");
    if (!container || !frameLabel || !uiLayout) throw new Error("Missing tldraw UI nodes");

    const fontBody = getComputedStyle(container).getPropertyValue("--font-body").trim();
    const frameFamily = getComputedStyle(frameLabel).fontFamily;
    const frameWeight = getComputedStyle(frameLabel).fontWeight;
    const layoutFamily = getComputedStyle(uiLayout).fontFamily;

    await document.fonts.ready;
    // Edge uses weight 400 only, so `font-display: swap` never fetches the 500
    // and 700 faces on its own. Request each bundled face by weight: that proves
    // every @font-face src resolves (a missing/broken asset rejects here).
    const requested = await Promise.all(
      [400, 500, 700].map((w) => document.fonts.load(`${w} 12px "Inter"`)),
    );

    const interFaces = [...document.fonts].filter((f) => f.family.replace(/"/g, "") === "Inter");
    const loadedBundled = interFaces.filter((f) => f.status === "loaded");

    return {
      fontBody,
      frameFamily,
      frameWeight,
      layoutFamily,
      interLoaded400: document.fonts.check('400 12px "Inter"'),
      interLoaded500: document.fonts.check('500 12px "Inter"'),
      interLoaded700: document.fonts.check('700 12px "Inter"'),
      requestedCounts: requested.map((faces) => faces.length),
      loadedBundledCount: loadedBundled.length,
      loadedBundledWeights: loadedBundled.map((f) => f.weight).sort(),
    };
  });

  expect(fontInfo.fontBody.toLowerCase()).toContain("inter");
  expect(fontInfo.frameFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.layoutFamily.toLowerCase()).toContain("inter");
  expect(fontInfo.frameWeight).toBe("400");
  // Each bundled weight resolves to at least one loaded face.
  for (const count of fontInfo.requestedCounts) expect(count).toBeGreaterThanOrEqual(1);
  expect(fontInfo.interLoaded400).toBe(true);
  expect(fontInfo.interLoaded500).toBe(true);
  expect(fontInfo.interLoaded700).toBe(true);
  expect(fontInfo.loadedBundledCount).toBeGreaterThanOrEqual(3);

  expect(
    fontResponses.some(
      (r) => r.url.includes("inter-latin-") && r.status >= 200 && r.status < 400,
    ),
    "expected at least one bundled Inter .woff2 request during editor load (owner bug: zero Inter in Network)",
  ).toBe(true);
});
