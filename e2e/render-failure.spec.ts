/**
 * Decision 5: a scene that throws while rendering must dispose its own root
 * (its `onCleanup`s run), report the error to the caller, and leave the scene
 * that was already on the canvas live and updating.
 *
 * Solid 2's universal `render()` mounts through the effect queue and flushes, so
 * a throw cannot simply be caught around `flush()` — an uncaught error there
 * halts the reactive system. The renderer builds the replacement root inside an
 * `<Errored>` boundary and only drops the live root once that succeeds.
 *
 * Both failure kinds are covered here: a throw in the component body and a
 * throw in a scheduled render effect. `Counter` is the liveness probe: it is a
 * signal in a different module, so its text keeps changing only while the root
 * that owns it is still reactive.
 */
import { expect, test } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { APP, expectNoReload, openEditor, save, shapes } from "./helpers.ts";

registerExampleIsolation();

const COUNTER = "components/Counter.tsx#0";

const PAGE = (body: string, imports = "") => `/** @solidraw-page-id solidraw-e2e000000000001 */
import Counter from "../components/Counter";
${imports}
export default function CanvasPage() {
${body}
}
`;

const LIVE = PAGE(`  return (
    <>
      <frame name="Canvas" w={640} h={480}>
        <rect x={80} y={100} w={200} h={110} color="blue" fill="semi" />
        <Counter />
      </frame>
    </>
  );`);

async function counterText(page: Parameters<typeof shapes>[0]): Promise<string | undefined> {
  return (await shapes(page))[COUNTER]?.text;
}

/** Resolves once the counter shows a value other than `from`. */
async function expectCounterTick(page: Parameters<typeof shapes>[0], from: string | undefined): Promise<string> {
  let seen = from;
  await expect
    .poll(async () => {
      seen = await counterText(page);
      return seen !== from;
    }, { timeout: 20_000 })
    .toBe(true);
  return seen!;
}

test("a scene that throws in its body keeps the live scene and the canvas keeps updating", async ({ page }) => {
  save(APP, LIVE);
  const loads = await openEditor(page, { pageName: "canvas" });
  const before = await counterText(page);
  expect(before).toMatch(/^Tick \d+$/);

  save(APP, PAGE(`  throw new Error("T2 body boom");`));
  await expect(page.getByTestId("scene-error")).toContainText("T2 body boom");

  // The failed root was disposed; the one already on the canvas still reacts.
  const after = await expectCounterTick(page, before);
  expect(after).not.toBe(before);
  expect(await page.evaluate(() => !!(window as any).__solidrawEditor)).toBe(true);
  await expectNoReload(page, loads);
});

test("a scene that throws in a scheduled render effect keeps the live scene and the canvas keeps updating", async ({ page }) => {
  save(APP, LIVE);
  const loads = await openEditor(page, { pageName: "canvas" });
  const before = await counterText(page);
  expect(before).toMatch(/^Tick \d+$/);

  save(
    APP,
    PAGE(
      `  createRenderEffect(() => { throw new Error("T2 effect boom"); });
  return <text x={40} y={40} text="never" />;`,
      `import { createRenderEffect } from "solid-js";`,
    ),
  );
  await expect(page.getByTestId("scene-error")).toContainText("T2 effect boom");

  const after = await expectCounterTick(page, before);
  expect(after).not.toBe(before);
  await expectNoReload(page, loads);
});
