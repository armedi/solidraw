/**
 * Decision 3: one Solid runtime. Every `solid-js` import — subpaths such as
 * `solid-js/refresh` included, and imports made from inside
 * `@solidjs/universal` / `@solidjs/web` — must resolve to the project's copy.
 *
 * Proven from what the browser actually fetched: every loaded `solid-js/dist/*`
 * module has to come from one install path.
 */
import { expect, test } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { openEditor } from "./helpers.ts";

registerExampleIsolation();

test("every loaded solid-js module comes from one install", async ({ page }) => {
  await openEditor(page);
  // Let the entry, the refresh runtime and a page's imports all land.
  await page.waitForTimeout(2000);

  const modules = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => entry.name)
      .filter((name) => /\/solid-js\/dist\/[^/]+\.js/.test(name))
      .map((name) => name.replace(/\?.*$/, "")),
  );

  expect(modules.length, "solid-js modules were loaded").toBeGreaterThan(0);
  const installs = new Set(modules.map((name) => name.split("/solid-js/")[0]!));
  expect([...installs], "one solid-js install served every module").toHaveLength(1);

  // The subpath the refresh transform uses is part of that same install.
  const paths = modules.map((name) => name.slice(name.indexOf("/solid-js/dist/")));
  expect(paths).toContain("/solid-js/dist/solid.dev.js");
  expect(paths.some((p) => p === "/solid-js/dist/refresh.dev.js" || p === "/solid-js/dist/refresh.js")).toBe(true);
});
