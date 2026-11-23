import { expect, test } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { openEditor, save } from "./helpers.ts";

registerExampleIsolation();

/**
 * Kept in sync with `e2e/fixtures/basic-pages/diagrams.tsx`, which the
 * isolation hook restores after every test. This spec drives real JSX through
 * the Solid compiler, the server tagger and the renderer, so `id` is proven to
 * survive compilation and never reach tldraw shape props.
 */
const FILE = "examples/basic/pages/diagrams.tsx";

const page = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
import { createSignal } from "solid-js";
function Card(props: { id: string }) {
  return <frame x={400} y={40} w={220} h={140} id={props.id}><text x={12} y={12} text="card" /></frame>;
}
export default function DiagramsPage() {
  const [name] = createSignal("signal-id");
  return (
    <>
${jsx}
    </>
  );
}
`;

const ELEMENTS = `
      <rect x={40} y={40} w={120} h={80} id="hero" />
      <Card id="card-a" />
      <rect x={40} y={200} w={120} h={80} id="" />
      <rect x={40} y={320} w={120} h={80} id={42} />
      <text x={40} y={440} text="signalled" id={name()} />
`;

/** Every shape's public id and shape props, keyed by structural key. */
function inventory(scope: import("@playwright/test").Page) {
  return scope.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => ({
      id: String(s.id),
      key: String(s.meta?.solidrawKey ?? ""),
      type: s.type,
      elementId: s.meta && "solidrawElementId" in s.meta ? s.meta.solidrawElementId : undefined,
      hasElementIdKey: !!s.meta && "solidrawElementId" in s.meta,
      props: Object.keys(s.props),
    }));
  });
}

async function waitForShapes(scope: import("@playwright/test").Page, count: number) {
  await expect.poll(async () => (await inventory(scope)).length, { timeout: 45_000 }).toBe(count);
  return inventory(scope);
}

test("a runtime `id` prop becomes meta.solidrawElementId, never a shape prop or shape id", async ({ page: browser }) => {
  save(FILE, page(ELEMENTS));
  await openEditor(browser, { pageName: "Diagrams" });
  const shapes = await waitForShapes(browser, 6);

  const byElementId = (id: string | null) => shapes.filter((s) => s.elementId === id);
  const hero = byElementId("hero");
  expect(hero).toHaveLength(1);
  expect(hero[0]!.type).toBe("geo");

  // An id forwarded through a component prop works like a literal.
  const card = byElementId("card-a");
  expect(card).toHaveLength(1);
  expect(card[0]!.type).toBe("frame");
  // Computed value from a signal.
  expect(byElementId("signal-id")).toHaveLength(1);

  // Nothing leaks into the tldraw records.
  for (const shape of shapes) {
    expect(shape.props).not.toContain("id");
    expect(shape.id).not.toContain("hero");
    expect(shape.id).not.toContain("card-a");
  }

  // No public id means no `solidrawElementId` key at all, not null: the empty
  // and non-string ids, and <Card>'s own <text> child (it has no id).
  const untagged = shapes.filter((s) => !s.hasElementIdKey);
  expect(untagged.filter((s) => s.type === "geo").map((s) => s.key).sort()).toEqual([
    "pages/diagrams.tsx#1",
    "pages/diagrams.tsx#2",
  ]);
  expect(untagged.filter((s) => s.type !== "geo").map((s) => s.type)).toEqual(["text"]);

  // Canvas identity is structural: `file#structuralId`, not the public id.
  expect(hero[0]!.key).toBe("pages/diagrams.tsx#0");
  expect(card[0]!.key).toBe("pages/diagrams.tsx#Card.0");
  expect(card[0]!.key).not.toContain("card-a");
});

test("a user `meta` entry cannot forge or override the public id", async ({ page: browser }) => {
  save(FILE, page(`
      <rect x={40} y={40} w={120} h={80} meta={{ solidrawElementId: "forged" }} />
      <rect x={40} y={200} w={120} h={80} id="real" meta={{ solidrawElementId: "forged" }} />
`));
  await openEditor(browser, { pageName: "Diagrams" });
  const shapes = await waitForShapes(browser, 2);

  const [untagged, tagged] = shapes;
  // `solidrawElementId` is SoliDraw's own key: without an `id` prop the user's
  // meta value is dropped, so the element has no public id at all.
  expect(untagged!.hasElementIdKey).toBe(false);
  expect(untagged!.elementId).toBeUndefined();
  // With an `id` prop, the prop wins over the user's meta value.
  expect(tagged!.elementId).toBe("real");
});

test("editing the id in source updates meta, and removing it clears to null", async ({ page: browser }) => {
  save(FILE, page(`      <rect x={40} y={40} w={120} h={80} id="before" />`));
  await openEditor(browser, { pageName: "Diagrams" });
  const before = await waitForShapes(browser, 1);
  expect(before[0]!.elementId).toBe("before");
  const shapeId = before[0]!.id;

  save(FILE, page(`      <rect x={40} y={40} w={120} h={80} id="after" />`));
  await expect.poll(async () => (await inventory(browser))[0]!.elementId, { timeout: 45_000 }).toBe("after");
  expect((await inventory(browser))[0]!.id).toBe(shapeId);

  save(FILE, page(`      <rect x={40} y={40} w={120} h={80} />`));
  await expect.poll(async () => (await inventory(browser))[0]!.elementId, { timeout: 45_000 }).toBeNull();
  expect((await inventory(browser))[0]!.id).toBe(shapeId);
  expect((await inventory(browser))[0]!.props).not.toContain("id");
});
