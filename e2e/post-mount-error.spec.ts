/**
 * A throw inside the *live* scene must not blank the canvas.
 *
 * `renderRoot` runs the scene under `<Errored>` for its whole lifetime, so a
 * throw that happens after a successful mount (a click handler writes a signal
 * and a component then throws) reaches the boundary rather than the `render()`
 * call stack. Before this was handled the boundary fell back to `null`: the
 * next batch deleted every shape and the error went unreported.
 *
 * The contract these cover:
 *  - the shapes already on the canvas stay there,
 *  - the error is reported with `console.error`,
 *  - a later source save that fixes the component still updates the canvas
 *    (the scene is not stuck on the fallback).
 */
import { expect, test, type Page } from "@playwright/test";
import { rmSync } from "node:fs";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  PAGES_DIR,
  center,
  expectSettled,
  openEditor,
  reloadEditor,
  save,
  shapes,
  switchTldrawPage,
  tldrawPageNames,
} from "./helpers.ts";

registerExampleIsolation();

const FILE = path.join(PAGES_DIR, "post-mount-error.tsx");
const PAGE = "post-mount-error";
const EFFECT_FILE = path.join(PAGES_DIR, "post-mount-effect-error.tsx");
const EFFECT_PAGE = "post-mount-effect-error";
const KEY = (id: string) => `pages/post-mount-error.tsx#${id}`;

/**
 * The click writes `clicks`; the array passed to `<For>` is rebuilt from it, so
 * the item component is re-instantiated and its body throws. That is the
 * "click handler sets a signal and a component throws" shape — a component body
 * on its own only ever runs once.
 */
const scene = (broken: boolean, initialClicks = 0) => `/** @solidraw-page-id solidraw-e2e000000000091 */
import { For, createSignal } from "solid-js";

function Guard(props) {
  ${broken ? 'if (props.count > 0) throw new Error("post-mount click boom");' : ""}
  return <text x={300} y={180} text="guard" />;
}

export default function PostMountError() {
  const [clicks, setClicks] = createSignal(${initialClicks});
  return (
    <frame name="Errors" w={640} h={420}>
      <rect x={40} y={40} w={200} h={80} color="blue" fill="semi" />
      <rect
        x={40} y={180} w={200} h={80} color="red" fill="semi"
        onClick={() => setClicks((n) => n + 1)}
      />
      <text x={300} y={60} text={"Clicks " + clicks()} />
      <For each={[clicks()]}>{(count) => <Guard count={count} />}</For>
    </frame>
  );
}
`;

/** Text drawn for the click counter, wherever its structural id landed. */
async function clickerText(page: Page) {
  const all = Object.values(await shapes(page));
  return all.map((s) => s.text).find((t) => typeof t === "string" && t.startsWith("Clicks")) ?? null;
}

async function pageKeys(page: Page) {
  return Object.keys(await shapes(page)).sort();
}

/** Write the page, reload so the client's page list includes it, then switch to it. */
async function openNewPage(page: Page, file: string, pageName: string, source: string) {
  save(file, source);
  await openEditor(page);
  // The client registers `import.meta.hot.accept` for the pages it booted with,
  // and a page file added while it runs is not in that list: the module has no
  // accept boundary, so a reload is what makes it selectable.
  await reloadEditor(page);
  await expect.poll(() => tldrawPageNames(page).then((n) => n.includes(pageName)), { timeout: 45_000 }).toBe(true);
  await switchTldrawPage(page, pageName);
}

async function clickRedRect(page: Page) {
  const all = await shapes(page);
  const red = Object.entries(all).find(([, s]) => s.type === "geo" && s.color === "red");
  expect(red, "the clickable rect is on the canvas").toBeTruthy();
  const at = await center(page, red![0]);
  await page.mouse.click(at.x, at.y);
}

test("a throw after a successful mount keeps the canvas and logs the error, and a later fix updates it", async ({ page }) => {
  try {
    await openNewPage(page, FILE, PAGE, scene(true));
    const before = await pageKeys(page);
    expect(before.length, "the scene mounted with its shapes").toBeGreaterThanOrEqual(5);
    expect(await clickerText(page)).toBe("Clicks 0");

    const errors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    page.on("pageerror", (e) => errors.push(String(e)));

    await clickRedRect(page);
    await expectSettled(page);

    // (b) the error was reported, not swallowed.
    await expect.poll(() => errors.join("\n"), { timeout: 15_000 }).toContain("post-mount click boom");

    // (a) the shapes already on the canvas are still there.
    expect(await pageKeys(page), "the canvas kept its shapes").toEqual(before);

    // Not stuck: a save that fixes the throwing body repaints the label.
    save(FILE, scene(false, 1));
    await expect.poll(() => clickerText(page), { timeout: 30_000 }).toBe("Clicks 1");
    expect(await pageKeys(page), "still the same shapes after the fix").toEqual(before);
  } finally {
    rmSync(FILE, { force: true });
    await reloadEditor(page, { pageName: "canvas" }).catch(() => undefined);
  }
});

test("a post-mount throw in a scheduled effect also keeps the canvas", async ({ page }) => {
  const effectBroken = `/** @solidraw-page-id solidraw-e2e000000000092 */
import { createEffect, createSignal } from "solid-js";

export default function EffectPostMount() {
  const [boom, setBoom] = createSignal(false);
  createEffect(
    () => boom(),
    (armed) => {
      if (armed) throw new Error("post-mount effect boom");
    },
  );
  return (
    <frame name="EffectErrors" w={520} h={320}>
      <rect x={40} y={40} w={180} h={70} color="red" fill="semi" onClick={() => setBoom(true)} />
      <text x={40} y={180} text="effect guard" />
    </frame>
  );
}
`;
  try {
    await openNewPage(page, EFFECT_FILE, EFFECT_PAGE, effectBroken);
    const before = await pageKeys(page);
    expect(before.length).toBeGreaterThanOrEqual(3);

    const errors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    page.on("pageerror", (e) => errors.push(String(e)));

    await clickRedRect(page);
    await expect.poll(() => errors.join("\n"), { timeout: 15_000 }).toContain("post-mount effect boom");
    expect(await pageKeys(page), "the canvas kept its shapes").toEqual(before);
  } finally {
    rmSync(EFFECT_FILE, { force: true });
    await reloadEditor(page, { pageName: "canvas" }).catch(() => undefined);
  }
});
