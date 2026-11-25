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
import path from "node:path";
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

/**
 * Decision 5 liveness: after a replacement render fails, the scene that was
 * already live must keep updating on signal writes — not merely be non-empty.
 *
 * The page's label is a signal the test drives through `globalThis.__t2SetTick`.
 * A replacement is then attempted through the renderer's own entry-refresh path
 * (`hotRefreshEntryScene`, the function behind the editor's
 * `__solidrawRefreshScene`) with a component that throws, and the original
 * scene must still reflect later writes.
 *
 * `render-failure.spec.ts`'s export-mode tests cannot cover this: the export
 * bridge unmounts the scene before mounting the next one (`swapTo`), so there is
 * no live scene for a failed replacement to preserve.
 */
const DRIVEN_BY_SIGNAL = `import { createEffect, createSignal } from "solid-js";
export default function Driven() {
  const [tick, setTick] = createSignal(0);
  globalThis.__t2SetTick = (n) => setTick(n);
  globalThis.__t2CreateEffect = createEffect;
  return (
    <>
      <text x={20} y={20} text={"tick " + tick()} />
      <rect x={20} y={60} w={120} h={60} />
    </>
  );
}
`;

/** The built renderer, importable in-page the same way `mermaid.spec.ts` does. */
const RENDERER = `/@fs${path.resolve("packages/vite-plugin-solidraw/dist/renderer.js")}`;

test("both failure kinds leave the previous scene reactive to signal writes", async ({ page }) => {
  const project = createExportProject({ extraPages: { "driven.tsx": DRIVEN_BY_SIGNAL } });
  const server = await startExportServer(project);
  try {
    await page.goto(`${server.url}/__solidraw/export`);
    await page.waitForFunction(() => Boolean((window as any).__solidrawExport));
    await page.evaluate(async () => {
      await (window as any).__solidrawExport.loadPage("pages/driven.tsx");
    });

    /**
     * The export surface has no `__solidrawEditor`; its SVG export is rendered
     * from the live tldraw shapes, so it reflects whatever the scene last wrote.
     */
    const label = async () => {
      const inventory = await page.evaluate(() => (window as any).__solidrawExport.ready());
      const keys = inventory.elements.map((e: { key: string }) => e.key);
      const image = await page.evaluate(
        (k) =>
          (window as any).__solidrawExport.exportImage(k, {
            format: "svg",
            background: false,
            darkMode: false,
            padding: 0,
            scale: 1,
          }),
        keys,
      );
      const svg = Buffer.from(image.base64, "base64").toString("utf8");
      return svg.match(/tick \d+/)?.[0] ?? null;
    };

    // The scene is live and reactive before any failed replacement.
    expect(await label()).toBe("tick 0");
    await page.evaluate(() => (globalThis as any).__t2SetTick(1));
    await expect.poll(label, { timeout: 10_000 }).toBe("tick 1");

    // Drive each failure kind through the renderer's replacement path.
    const results = await page.evaluate(async (rendererUrl) => {
      const renderer = await import(/* @vite-ignore */ rendererUrl);
      const createEffect = (globalThis as any).__t2CreateEffect;
      const out: Record<string, string | null> = {};
      for (const kind of ["body", "effect"]) {
        const Scene =
          kind === "body"
            ? () => {
                throw new Error("T2 replacement body boom");
              }
            : () => {
                // Solid 2's two-function effect: the effect arm throws after
                // the root has built — the scheduled-render-effect kind.
                createEffect(
                  () => true,
                  () => {
                    throw new Error("T2 replacement effect boom");
                  },
                );
                return null;
              };
        try {
          renderer.hotRefreshEntryScene(() => Scene, { preserveInstanceKeys: true });
          out[kind] = null;
        } catch (error) {
          out[kind] = error instanceof Error ? error.message : String(error);
        }
      }
      return out;
    }, RENDERER);

    // Both failures reached the caller ...
    expect(results.body).toContain("T2 replacement body boom");
    expect(results.effect).toContain("T2 replacement effect boom");

    // ... and the original scene is still on the canvas and still reactive.
    await page.evaluate(() => (globalThis as any).__t2SetTick(2));
    await expect.poll(label, { timeout: 10_000 }).toBe("tick 2");
    await page.evaluate(() => (globalThis as any).__t2SetTick(3));
    await expect.poll(label, { timeout: 10_000 }).toBe("tick 3");
  } finally {
    await server.close();
    removeExportProject(project);
  }
});
