/**
 * A child module's container replaced by another container type (frame →
 * group) keeps its children on the canvas. This is the only e2e proof of a
 * child structural refresh reconciling children under the replacement; prop
 * edits alone are covered by sync.spec.ts and source-driven structural inserts
 * by sync.spec.ts's sequential-edit flow.
 */
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { BADGE, expectEditorSyncIdle, openEditor, read, save } from "./helpers.ts";

registerExampleIsolation();
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", (e) => errors.push(`${e.message}\n${e.stack ?? ""}`));
});
test.afterEach(async ({ page }) => {
  expect(pageErrors.get(page) ?? []).toEqual([]);
});

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");

type Shape = { id: string; type: string; x: number; y: number; parent: string; key: string };
async function shapes(page: Page): Promise<Shape[]> {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => ({ id: s.id, type: s.type, x: s.x, y: s.y, parent: s.parentId, key: String(s.meta?.solidrawKey ?? "") }));
  });
}
const CHILDREN = `<geo x={20} y={20} w={100} h={60} /><text x={20} y={100} text="Child" />`;

test("a child component's container replaced by another container type keeps its children", async ({ page }) => {
  save(BADGE, `export default function Badge() {
  return <frame x={100} y={100} w={300} h={200}>${CHILDREN}</frame>;
}
`);
  save(FILE, `/** @solidraw-page-id solidraw-e2e000000000004 */
import Badge from "../components/Badge.tsx";
export const name = "Diagrams";
export default function DiagramsPage() {
  return <><Badge /></>;
}
`);
  await openEditor(page, { pageName: "Diagrams" });
  await expectEditorSyncIdle(page, { ms: 300 });
  expect((await shapes(page)).map((s) => s.type).sort()).toEqual(["frame", "geo", "text"]);

  save(BADGE, read(BADGE).replace("<frame", "<group").replace("</frame>", "</group>"));
  await expect.poll(async () => (await shapes(page)).map((s) => s.type).sort(), { timeout: 15_000 }).toEqual(["geo", "group", "text"]);
  await expectEditorSyncIdle(page, { timeout: 25_000, ms: 600 });
  const now = await shapes(page);
  expect(now.map((s) => s.type).sort()).toEqual(["geo", "group", "text"]);
  const group = now.find((s) => s.type === "group")!;
  for (const child of now.filter((s) => s.type !== "group")) expect(child.parent).toBe(group.id);
  await expect(page.getByTestId("scene-error")).toHaveCount(0);
});
