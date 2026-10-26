import { expect, test } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { openEditor, shapes } from "./helpers.ts";

registerExampleIsolation();

/** Counter is in committed pages/canvas.tsx — no save() / disk injection in this test. */
test("default canvas page: Counter signal ticks (fresh dist, pnpm dev path)", async ({ page }) => {
  await openEditor(page);
  const counterKey = "components/Counter.tsx#0";
  await expect.poll(async () => {
    const t = (await shapes(page))[counterKey]?.text ?? "";
    return t.startsWith("Tick ") && Number(t.replace("Tick ", "")) >= 2;
  }, { timeout: 20_000 }).toBe(true);
  const n1 = Number(((await shapes(page))[counterKey].text ?? "").replace("Tick ", ""));
  await page.waitForTimeout(2800);
  const n2 = Number(((await shapes(page))[counterKey].text ?? "").replace("Tick ", ""));
  expect(n2).toBeGreaterThan(n1);
});
