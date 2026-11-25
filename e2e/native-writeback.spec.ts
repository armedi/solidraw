import { expect, test } from "@playwright/test";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import { ARTIFACTS, dragOnCanvas, expectEditorSyncIdle, expectParses, openEditor, read, reloadEditor, save, shapes } from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const K = (id: string) => `pages/diagrams.tsx#${id}`;
const scene = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() { return (<>${jsx}</>); }\n`;

test("literal-point arrows persist move and rotation; ref-bound arrows keep their terminals", async ({ page }) => {
  save(FILE, `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function Page() { let a; let b; return <>
  <arrow x={40} y={40} start={{x:0,y:0}} end={{x:180,y:70}} dash="solid" />
  <rect ref={a} x={400} y={40} w={100} h={60} />
  <rect ref={b} x={600} y={40} w={100} h={60} />
  <arrow start={a} end={b} />
</>; }\n`);
  await openEditor(page, { pageName: "Diagrams" });
  const first = (await shapes(page))[K("0")];
  // Hit a point on the literal arrow's shaft, not the empty bounding-box centre.
  const from = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    return ed.pageToScreen(ed.getShapePageTransform(id).applyToPoint({ x: 70, y: 70 * 70 / 180 }));
  }, first.id);
  await dragOnCanvas(page, from, { x: from.x + 80, y: from.y + 40 });
  await expect.poll(() => (read(FILE).match(/<arrow[^>]+/) ?? [])[0]).not.toContain("x={40}");
  await expectEditorSyncIdle(page);
  await page.evaluate((id) => { (window as any).__solidrawEditor.updateShape({ id, type: "arrow", rotation: Math.PI / 3 }); }, first.id);
  await expect.poll(() => read(FILE)).toMatch(/rotation=\{59\.999|rotation=\{60\}/);
  await expectEditorSyncIdle(page);
  const moved = (await shapes(page))[K("0")];
  expect(moved.x).not.toBe(first.x);
  expect(moved.y).not.toBe(first.y);
  expect(read(FILE)).toContain("start={a} end={b}");
  expectParses(FILE);
  await page.screenshot({ path: path.join(ARTIFACTS, "native-unbound-arrow-transform.png") });
  await reloadEditor(page, { pageName: "Diagrams" });
  const after = (await shapes(page))[K("0")];
  expect([after.x, after.y]).toEqual([moved.x, moved.y]);
  const details = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const [literal, bound] = ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow");
    return { rotation: literal.rotation, literal: ed.getBindingsFromShape(literal.id, "arrow").length,
      bound: ed.getBindingsFromShape(bound.id, "arrow").map((b: any) => b.props.terminal).sort() };
  });
  expect(details.rotation).toBeCloseTo(Math.PI / 3, 12);
  expect(details.literal).toBe(0);
  expect(details.bound).toEqual(["end", "start"]);
});

test("closed filled draw style edits survive source writeback and reload", async ({ page }) => {
  save(FILE, scene(`<draw x={40} y={40} fill="none" isClosed={false} dash="solid" segments={[{type:"free",points:[{x:0,y:0,z:0.5},{x:120,y:0,z:0.5},{x:60,y:100,z:0.5},{x:0,y:0,z:0.5}]}]} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => (await shapes(page))[K("0")]?.type).toBe("draw");
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const draw = ed.getCurrentPageShapes()[0];
    ed.select(draw.id);
    ed.updateShape({ id: draw.id, type: "draw", props: { fill: "solid", isClosed: true, color: "green" } });
  });
  await expect.poll(() => read(FILE)).toContain('fill="solid"');
  await expect.poll(() => read(FILE)).toContain("isClosed={true}");
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await reloadEditor(page, { pageName: "Diagrams" });
  const props = await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes()[0].props);
  expect(props).toMatchObject({ fill: "solid", isClosed: true, color: "green" });
  await page.screenshot({ path: path.join(ARTIFACTS, "native-closed-filled-draw.png") });
});

test("source reconciles update locks and remove locked nested shapes", async ({ page }) => {
  const source = scene(`
  <group x={40} y={40} isLocked={true}>
    <rect x={0} y={0} w={100} h={80} isLocked={true} />
    <rect x={140} y={0} w={100} h={80} />
  </group>
  <rect x={400} y={40} w={100} h={80} isLocked={true} />
`);
  save(FILE, source);
  await openEditor(page, { pageName: "Diagrams" });
  const lockState = () => page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().map((s: any) => [s.meta?.solidrawKey, s.isLocked]));
  await expect.poll(lockState).toContainEqual([K("1"), true]);
  save(FILE, source.replace('<rect x={0} y={0} w={100} h={80} isLocked={true} />', '<text x={0} y={0} isLocked={true} text="Replaced" />'));
  await expect.poll(async () => (await shapes(page))[K("0.0")]?.type).toBe("text");
  await expect.poll(async () => Object.values(await shapes(page)).filter((s) => s.type === "geo").length).toBe(2);
  save(FILE, source.replaceAll("isLocked={true}", "isLocked={false}"));
  await expect.poll(async () => (await lockState()).every((s: any) => !s[1])).toBe(true);
  save(FILE, source);
  await expect.poll(lockState).toContainEqual([K("0.0"), true]);
  // Same-count HMR drives incremental lock updates; removing the group drives
  // full reconciliation and must delete both the locked parent and descendants.
  save(FILE, source.replace(/  <group[\s\S]*?<\/group>\n/, ""));
  await expect.poll(async () => Object.values(await shapes(page)).map((s) => s.type)).toEqual(["geo"]);
  expect((await shapes(page))[K("0")]).toBeTruthy();
  await page.screenshot({ path: path.join(ARTIFACTS, "native-locked-source-removal.png") });
});

test("arrow labels round-trip from source text through canvas richText edits", async ({ page }) => {
  save(FILE, scene(`<arrow x={40} y={40} start={{x:0,y:0}} end={{x:180,y:0}} text="Hello" />`));
  await openEditor(page, { pageName: "Diagrams" });
  const labelText = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    return (arrow.props.richText.content ?? [])
      .flatMap((block: any) => block.content ?? [])
      .map((span: any) => span.text ?? "")
      .join("");
  });
  await expect.poll(labelText).toBe("Hello");
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    ed.updateShape({
      id: arrow.id,
      type: "arrow",
      props: { richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Edited" }] }] } },
    });
  });
  await expect.poll(() => read(FILE)).toContain('text="Edited"');
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await reloadEditor(page, { pageName: "Diagrams" });
  await expect.poll(labelText).toBe("Edited");
});
