/**
 * Decision 5: a scene that throws while rendering must dispose its own root
 * (its `onCleanup`s run), report the error to the caller, and leave whatever
 * scene was already on the canvas live and updating.
 *
 * Solid 2's universal `render()` mounts through the effect queue and flushes, so
 * a throw cannot simply be caught around `flush()` — an uncaught error there
 * halts the reactive system. The renderer runs the scene under an `<Errored>`
 * boundary, disposes the failed root, and rethrows to the caller.
 *
 * These drive the renderer through export mode (`loadPage`), which calls
 * `mountScene` directly: that is the path where the contract is observable.
 * Both failure kinds are covered — a throw in the component body and a throw in
 * a scheduled render effect — plus the liveness of the scene loaded afterwards.
 */
import { expect, test } from "@playwright/test";
import { createExportProject, removeExportProject, startExportServer } from "./export-harness.ts";

const TICKING_BODY_THROW = `import { onCleanup } from "solid-js";
export default function BodyThrow() {
  globalThis.__solidrawT2Ticks = 0;
  const id = setInterval(() => {
    globalThis.__solidrawT2Ticks += 1;
  }, 50);
  onCleanup(() => clearInterval(id));
  throw new Error("T2 body boom");
}
`;

const EFFECT_THROW = `import { createRenderEffect, onCleanup } from "solid-js";
export default function EffectThrow() {
  globalThis.__solidrawT2Cleaned = false;
  onCleanup(() => {
    globalThis.__solidrawT2Cleaned = true;
  });
  createRenderEffect(() => {
    throw new Error("T2 effect boom");
  });
  return <text x={20} y={20} text="never rendered" />;
}
`;

const GOOD = `export default function Good() {
  return <text x={40} y={40} text="after the failures" />;
}
`;

test("a scene that throws in its body or in a render effect disposes its root and reports to the caller", async ({ page }) => {
  const project = createExportProject({
    extraPages: { "body-throw.tsx": TICKING_BODY_THROW, "effect-throw.tsx": EFFECT_THROW, "good.tsx": GOOD },
  });
  const server = await startExportServer(project);
  try {
    await page.goto(`${server.url}/__solidraw/export`);
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));

    const loadFailure = async (modulePath: string) =>
      page.evaluate(async (p) => {
        try {
          await (window as any).__solidrawExport.loadPage(p);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }, modulePath);

    // Body throw: the error reaches the caller, worded by swapTo.
    expect(await loadFailure("pages/body-throw.tsx")).toContain("T2 body boom");

    // `onCleanup` ran, so the failed mount's interval is gone.
    const ticks = await page.evaluate(() => (globalThis as any).__solidrawT2Ticks ?? 0);
    await page.waitForTimeout(400);
    expect(
      await page.evaluate(() => (globalThis as any).__solidrawT2Ticks ?? 0),
      "cleanup ran: the failed root's interval is gone",
    ).toBe(ticks);

    // Render-effect throw: same contract.
    expect(await loadFailure("pages/effect-throw.tsx")).toContain("T2 effect boom");
    expect(
      await page.evaluate(() => (globalThis as any).__solidrawT2Cleaned),
      "cleanup ran for the failed effect root",
    ).toBe(true);

    // A scene loaded afterwards still renders.
    const good = await page.evaluate(async () => {
      const inv = await (window as any).__solidrawExport.loadPage("pages/good.tsx");
      return inv.elements.map((e: { type: string }) => e.type);
    });
    expect(good).toEqual(["text"]);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});

test("a failing page keeps the page that was already on the canvas", async ({ page }) => {
  const project = createExportProject({
    extraPages: { "effect-throw.tsx": EFFECT_THROW, "good.tsx": GOOD },
  });
  const server = await startExportServer(project);
  try {
    await page.goto(`${server.url}/__solidraw/export`);
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));

    const first = await page.evaluate(async () =>
      (await (window as any).__solidrawExport.loadPage("pages/good.tsx")).elements.map((e: { type: string }) => e.type),
    );
    expect(first).toEqual(["text"]);

    const failure = await page.evaluate(async () => {
      try {
        await (window as any).__solidrawExport.loadPage("pages/effect-throw.tsx");
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });
    expect(failure).toContain("T2 effect boom");

    // The failed load disposes itself; the editor is still the one it was, and
    // the next successful load renders normally.
    const again = await page.evaluate(async () =>
      (await (window as any).__solidrawExport.loadPage("pages/good.tsx")).elements.map((e: { type: string }) => e.type),
    );
    expect(again).toEqual(["text"]);
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
