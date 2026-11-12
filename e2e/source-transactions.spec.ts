import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import { ARTIFACTS, openEditor, read, save } from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const file = "pages/diagrams.tsx";
const source = (jsx: string) => `/** @solidraw-page-id source-transactions */\nexport const name = "Diagrams";\nexport default function Diagrams() { return (<>${jsx}</>); }\n`;
async function call(page: Page, method: string, body: Record<string, unknown>) {
  const response = await page.request.post(`/__solidraw/api/${method}`, { data: body });
  expect(response.ok()).toBe(true);
  const result = await response.json(); expect(result, `${method}: ${JSON.stringify(result)}`).toMatchObject({ ok: true });
  return result;
}
async function snapshot(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const sortablePoints = (points: any) => {
      if (!points || typeof points !== "object") return points;
      return Object.values(points)
        .sort((a: any, b: any) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
        .map((p: any) => ({ x: p.x, y: p.y }));
    };
    return ed.getCurrentPageShapes().filter((s: any) => s.meta.solidrawFile === "pages/diagrams.tsx")
      .map((s: any) => ({
        key: s.meta.solidrawKey, type: s.type, x: s.x, y: s.y, rotation: s.rotation, opacity: s.opacity,
        // Line-point ids/indices are freshly jittered fractional keys on every
        // shape creation; compare the geometry they order, not their aliases.
        props: s.type === "line" ? { ...s.props, points: sortablePoints(s.props.points) } : s.props,
      }))
      .sort((a: any, b: any) => a.key.localeCompare(b.key));
  });
}
async function fitCanvas(page: Page) {
  await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const bounds = ed.getCurrentPageBounds();
    if (bounds) ed.zoomToBounds(bounds, { animation: { duration: 0 }, inset: 64 });
  });
}

test("conversion API, server undo and server redo reconcile exact source snapshots onto the live canvas", async ({ page }) => {
  const original = source(`<mermaid x={40} y={40} rotation={30} opacity={0.5}>{\`flowchart LR\nA-->B\`}</mermaid>`);
  save(FILE, original);
  await openEditor(page, { pageName: "Diagrams" });
  await expect.poll(async () => (await snapshot(page)).map((s: any) => s.type)).toEqual(["solidraw-mermaid"]);
  // T1 renders the tag as one diagram object. Wait for Pele's natural size and
  // the font-ready flag so the undo snapshot compares settled props.
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const shape = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawFile === "pages/diagrams.tsx");
    return Boolean(shape && shape.props.fontReady && shape.props.w > 0);
  })).toBe(true);
  const before = await snapshot(page);
  const selected = { file, stableId: "0" };
  const checked = await call(page, "checkMermaidConvertible", selected);
  expect(checked.source).toBe("flowchart LR\nA-->B");
  const txId = randomUUID();
  const converted = await call(page, "convertMermaidToShapes", {
    ...selected, txId, expectedSource: checked.source, children: [
      { tag: "rect", props: { x: 0, y: 0, w: 80, h: 40, color: "blue", fill: "solid" } },
      { tag: "line", props: { x: 0, y: 0, points: [{ x: 80, y: 20 }, { x: 140, y: 20 }], color: "black" } },
      { tag: "text", props: { x: 140, y: 0, text: "Editable", font: "sans", size: "s" } },
    ],
  });
  expect(converted.ids).toEqual(["0", "0.0", "0.1", "0.2"]);
  await expect.poll(async () => (await snapshot(page)).map((s: any) => s.type)).toEqual(["group", "geo", "line", "text"]);
  const native = await snapshot(page), written = read(FILE);
  expect(written).not.toContain("mermaid"); expect(written).not.toContain("flowchart");
  await fitCanvas(page);
  await page.screenshot({ path: path.join(ARTIFACTS, "server-conversion-native.png") });
  await call(page, "undoMermaidConversion", { txId });
  expect(read(FILE)).toBe(original);
  await expect.poll(() => snapshot(page)).toEqual(before);
  await call(page, "redoMermaidConversion", { txId });
  expect(read(FILE)).toBe(written);
  await expect.poll(() => snapshot(page)).toEqual(native);
});

test("ungrouping rotated translucent native content preserves live page geometry and rendered opacity", async ({ page }) => {
  save(FILE, source(`<group name="outer" x={100} y={50} rotation={30} opacity={0.5}>
    <rect name="rect" x={10} y={20} w={40} h={30} rotation={10} opacity={0.5} />
    <diamond name="diamond" x={70} y={20} w={40} h={30} />
    <line name="line" points={[{x:20,y:70},{x:80,y:80}]} />
    <arrow name="arrow" start={{x:80,y:80}} end={{x:120,y:100}} />
    <text name="text" x={130} y={20} text="Kept" />
    <draw name="draw" segments={[{type:"free",points:[{x:20,y:100,z:0.5},{x:60,y:120,z:0.5}]}]} />
    <group name="nested" x={160} y={100} rotation={15} opacity={0.5}>
      <ellipse name="ellipse" x={0} y={0} w={50} h={30} />
      <rect name="inner" x={60} y={40} w={20} h={30} />
    </group>
  </group>`));
  await openEditor(page, { pageName: "Diagrams" });
  await fitCanvas(page);
  const geometry = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const rendered = new Map(ed.getRenderingShapes().map((r: any) => [r.id, r.opacity]));
    return ed.getCurrentPageShapes().filter((s: any) => s.meta.solidrawFile === "pages/diagrams.tsx" && s.meta.solidrawName !== "outer")
      .map((s: any) => {
        const m = ed.getShapePageTransform(s.id), b = ed.getShapePageBounds(s.id);
        return { name: s.meta.solidrawName, type: s.type, matrix: [m.a, m.b, m.c, m.d, m.e, m.f], bounds: [b.x, b.y, b.w, b.h], opacity: rendered.get(s.id) };
      }).sort((a: any, b: any) => a.name.localeCompare(b.name));
  });
  await expect.poll(async () => (await geometry()).length).toBe(9);
  const before = await geometry();
  expect(before.filter((s: any) => s.type !== "group").every((s: any) => Number.isFinite(s.opacity))).toBe(true);
  await call(page, "unwrapJsxGroup", { file, stableId: "0" });
  await expect.poll(async () => (await snapshot(page)).length).toBe(9);
  const after = await geometry();
  expect(after.map((s: any) => [s.name, s.type, s.opacity])).toEqual(before.map((s: any) => [s.name, s.type, s.opacity]));
  for (let i = 0; i < before.length; i++) for (const key of ["matrix", "bounds"] as const) {
    for (let j = 0; j < before[i][key].length; j++) expect(after[i][key][j]).toBeCloseTo(before[i][key][j], 6);
  }
  await page.screenshot({ path: path.join(ARTIFACTS, "server-ungroup-geometry.png") });
});
