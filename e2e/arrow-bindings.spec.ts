import { expect, test, type Page } from "@playwright/test";
import { parse } from "@babel/parser";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import { ARTIFACTS, delayHmr, dragOnCanvas, expectEditorSyncIdle, expectNoReload, focusTldrawApplication, openEditor, read, reloadEditor, save } from "./helpers.ts";

registerExampleIsolation();
test.beforeEach(async ({ page }) => {
  page.on("console", (m) => { if (m.type() === "warning" || m.type() === "error") console.log("BROWSER", m.type(), m.text()); });
});
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const K = (id: string) => `pages/diagrams.tsx#${id}`;
const fixture = (rotation = 0, opacity = 1, two = false) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() {
  return <>
    <group x={300} y={160} rotation={${rotation}} opacity={${opacity}}>
      <group x={0} y={0}>
        <geo x={20} y={10} w={140} h={70} />
        <text x={20} y={110}>One</text>
      </group>
      <group x={0} y={200}>
        <geo x={20} y={0} w={140} h={70} />
        <text x={20} y={100}>Two</text>
      </group>
      <arrow name="A" x={260} y={40} start={{ x: 0, y: 0 }} end={{ x: 120, y: 0 }} />
${two ? '      <arrow name="B" x={260} y={120} start={{ x: 0, y: 0 }} end={{ x: 120, y: 0 }} />\n' : ""}      <line x={260} y={220} points={[{ x: 0, y: 0 }, { x: 70, y: 50 }, { x: 140, y: 0 }]} />
    </group>
  </>;
}
`;

function slices(source: string): string[] {
  const out: string[] = [];
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "JSXElement") out.push(source.slice(node.start, node.end));
    for (const [k, v] of Object.entries(node)) {
      if (["loc", "tokens", "comments", "extra"].includes(k)) continue;
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object" && "type" in v) walk(v);
    }
  };
  walk(parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] }));
  return out;
}
function untouched(before: string, after: string, changed: string[]) {
  const kept = slices(before).filter((s) => !changed.some((c) => s.includes(c)));
  expect(kept.length).toBeGreaterThan(0);
  for (const s of kept) expect(after, `changed unrelated element: ${s}`).toContain(s);
  expect(after).not.toMatch(/<(?:geo|text|line|group)\b[^>]*\b(?:start|end)=/);
  expect(after).not.toContain("data-solidraw-batch-");
}
async function shapeId(page: Page, key: string) {
  return page.evaluate((key) => {
    const ed = (window as any).__solidrawEditor;
    const shape = ed.getCurrentPageShapes().find((s: any) => s.id === key || s.meta?.solidrawKey === key || s.type === "arrow" && s.meta?.solidrawName === key);
    if (!shape) throw new Error(`Missing shape ${key}`);
    return shape.id as string;
  }, key);
}
async function center(page: Page, key: string) {
  const id = await shapeId(page, key);
  return page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor, b = ed.getShapePageBounds(id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, id);
}
async function handle(page: Page, arrow: string, terminal: "start" | "end") {
  const id = await shapeId(page, arrow);
  return page.evaluate(({ id, terminal }) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select"); ed.select(id); ed.focus();
    const h = ed.getShapeHandles(ed.getShape(id)).find((h: any) => h.id === terminal);
    return ed.pageToScreen(ed.getShapePageTransform(id).applyToPoint(h));
  }, { id, terminal });
}
async function bind(page: Page, arrow: string, terminal: "start" | "end", target: string) {
  const from = await handle(page, arrow, terminal), to = await center(page, target);
  await page.waitForTimeout(120);
  await dragOnCanvas(page, from, to);
}
async function detach(page: Page, arrow: string) {
  const from = await handle(page, arrow, "end");
  const to = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor, b = document.querySelector('[data-testid="canvas"]')!.getBoundingClientRect();
    for (let y = b.top + 80; y < b.bottom - 80; y += 50) for (let x = b.left + 80; x < b.right - 80; x += 50) {
      if (!ed.getShapeAtPoint(ed.screenToPage({ x, y }), { hitInside: true, margin: 20 })) return { x, y };
    }
    throw new Error("No empty canvas point");
  });
  await page.waitForTimeout(120); await dragOnCanvas(page, from, to);
}
async function arrows(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "arrow").map((s: any) => {
      const transform = ed.getShapePageTransform(s.id);
      const handles = ed.getShapeHandles(s);
      return {
        id: s.id as string, name: String(s.meta?.solidrawName), origin: transform.applyToPoint({ x: 0, y: 0 }),
        start: transform.applyToPoint(handles.find((h: any) => h.id === "start")), end: transform.applyToPoint(handles.find((h: any) => h.id === "end")), rotation: transform.rotation(),
        opacity: ed.getRenderingShapes().find((r: any) => r.id === s.id)?.opacity,
        bindings: ed.getBindingsFromShape(s.id, "arrow").map((b: any) => ({ terminal: b.props.terminal, target: ed.getShape(b.toId).meta.solidrawKey })).sort((a: any, b: any) => a.terminal.localeCompare(b.terminal)),
      };
    });
  });
}
const boundTerminals = (live: { bindings: unknown[] }[]) => live.reduce((n, a) => n + a.bindings.length, 0);
const sourceBoundTerminals = (source: string) => (source.match(/<arrow\b[^>]*>/g) ?? []).reduce((n, a) => n + (a.match(/\b(?:start|end)=\{(?:\w+|\{ to: )/g) ?? []).length, 0);
async function count(page: Page) { return page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().length); }
async function idle(page: Page) { await expectEditorSyncIdle(page, { timeout: 25_000, ms: 300 }); }
async function dragShape(page: Page, key: string, dx: number) {
  const id = await shapeId(page, key);
  await page.evaluate((id) => { const ed = (window as any).__solidrawEditor; ed.select(id); ed.focus(); }, id);
  // HMR remains held, but avoid interpreting two drags at the same screen
  // point as a double-click (which enters tldraw text editing, not dragging).
  await page.waitForTimeout(600);
  const from = await center(page, id); await dragOnCanvas(page, from, { x: from.x + dx, y: from.y });
}
function conflictResponse(page: Page) {
  // The write is flushed after a debounce and, under a loaded serial run, the
  // conflict answer can take longer than the sibling 15 s source polls allow.
  return page.waitForResponse(async (r) => r.url().endsWith("/applySourceBatch") && (await r.json()).conflict === true, { timeout: 20_000 });
}

// The 30°/0.6 row subsumes the 0°/1 row: the same attach/detach code path under a
// non-trivial transform and opacity, so a single row proves the contract.
for (const [rotation, opacity] of [[30, 0.6]]) {
  test(`nested attachment and detachment survive reload (${rotation}°, opacity ${opacity})`, async ({ page }) => {
    const before = fixture(rotation, opacity); save(FILE, before);
    await openEditor(page, { pageName: "Diagrams" });
    await expect.poll(() => count(page)).toBe(9);
    const initial = (await arrows(page))[0];
    await bind(page, "A", "end", K("0.1.0"));
    await expect.poll(() => read(FILE)).toMatch(/<arrow[^>]*end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
    await idle(page);
    const attached = read(FILE);
    expect(attached).toContain(`<geo x={20} y={0} w={140} h={70} ref={geo0_1_0} />`);
    expect(attached).toContain(`start={{ x: 0, y: 0 }}`);
    untouched(before, attached, [slices(before).find((s) => s.startsWith("<arrow"))!, `<geo x={20} y={0} w={140} h={70} />`]);
    const live = await arrows(page);
    expect(live).toHaveLength(1); expect(live[0].bindings).toEqual([{ terminal: "end", target: K("0.1.0") }]);
    for (const axis of ["x", "y"] as const) expect(live[0].origin[axis]).toBeCloseTo(initial.origin[axis], 1);
    expect(await count(page)).toBe(9);
    await page.screenshot({ path: path.join(ARTIFACTS, `t5-attached-${rotation}.png`) });
    await reloadEditor(page, { pageName: "Diagrams" });
    const loaded = await arrows(page);
    expect(loaded).toHaveLength(1); expect(loaded[0].bindings).toEqual(live[0].bindings);
    for (const p of ["origin", "start", "end"] as const) for (const axis of ["x", "y"] as const) expect(loaded[0][p][axis]).toBeCloseTo(live[0][p][axis], 1);
    expect(loaded[0].rotation).toBeCloseTo(live[0].rotation, 6);
    expect(loaded[0].opacity).toBe(live[0].opacity);
    await detach(page, "A");
    await expect.poll(() => read(FILE)).toMatch(/<arrow[^>]*end=\{\{ x:/);
    await idle(page);
    untouched(attached, read(FILE), [slices(attached).find((s) => s.startsWith("<arrow"))!]);
    expect(await arrows(page)).toMatchObject([{ bindings: [] }]); expect(await count(page)).toBe(9);
    await reloadEditor(page, { pageName: "Diagrams" });
    expect(await arrows(page)).toMatchObject([{ bindings: [] }]); expect(await count(page)).toBe(9);
  });

  test(`both ends and two arrows retry stale locators without reload (${rotation}° opacity ${opacity})`, async ({ page }) => {
    const hmr = await delayHmr(page);
    const before = fixture(rotation, opacity, true); save(FILE, before);
    const loads = await openEditor(page, { pageName: "Diagrams" }); await idle(page);
    const a = await shapeId(page, "A"), b = await shapeId(page, "B");
    hmr.hold();
    await bind(page, a, "start", K("0.0.0"));
    await expect.poll(() => read(FILE)).toMatch(/<arrow name="A"[^>]*start=\{(?:geo0_0_0|\{ to: geo0_0_0,)/);
    const conflict = conflictResponse(page);
    await bind(page, b, "end", K("0.1.0"));
    await conflict;
    hmr.release();
    await expect.poll(() => read(FILE), { timeout: 15_000 }).toMatch(/<arrow name="B"[^>]*end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
    await idle(page);
    hmr.hold();
    await bind(page, a, "end", K("0.1.0"));
    await expect.poll(() => read(FILE)).toMatch(/<arrow name="A"[^>]*start=\{(?:geo0_0_0|\{ to: geo0_0_0,)[^>]*?end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
    const conflict2 = conflictResponse(page);
    await bind(page, b, "start", K("0.0.0"));
    await conflict2; hmr.release();
    await expect.poll(() => read(FILE), { timeout: 15_000 }).toMatch(/<arrow name="B"[^>]*start=\{(?:geo0_0_0|\{ to: geo0_0_0,)[^>]*?end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
    await idle(page);
    const live = await arrows(page);
    expect(live).toHaveLength(2); expect(await count(page)).toBe(10);
    for (const arrow of live) expect(arrow.bindings).toEqual([{ terminal: "end", target: K("0.1.0") }, { terminal: "start", target: K("0.0.0") }]);
    untouched(before, read(FILE), slices(before).filter((s) => s.startsWith("<arrow") || s.startsWith("<geo")));
    await expectNoReload(page, loads);
    await reloadEditor(page, { pageName: "Diagrams" });
    const loaded = await arrows(page); expect(loaded).toHaveLength(2); expect(await count(page)).toBe(10);
    for (const arrow of live) expect(loaded.find((a: any) => a.name === arrow.name).bindings).toEqual(arrow.bindings);
  });
}

test("identical shapes: drag A then delete A while HMR is delayed leaves B untouched", async ({ page }) => {
  const hmr = await delayHmr(page);
  const before = fixture().replace('x={20} y={0} w={140}', 'x={20} y={10} w={140}')
    .replace('<group x={0} y={0}>', '<frame x={0} y={0} w={220} h={180}>')
    .replace('<group x={0} y={200}>', '<frame x={0} y={200} w={220} h={180}>')
    .replace('      </group>', '      </frame>').replace('      </group>', '      </frame>');
  save(FILE, before);
  await openEditor(page, { pageName: "Diagrams" }); await idle(page); hmr.hold();
  await dragShape(page, K("0.0.0"), 40);
  await expect.poll(() => read(FILE)).not.toBe(before);
  const conflict = conflictResponse(page);
  await focusTldrawApplication(page, undefined, { escape: false }); await page.keyboard.press("Delete");
  await conflict; hmr.release();
  await expect.poll(() => slices(read(FILE)).filter((s) => s.startsWith("<geo")).length).toBe(1); await idle(page);
  expect(read(FILE)).toContain(`<geo x={20} y={10} w={140} h={70} />`);
  expect(read(FILE)).toContain(`<frame x={0} y={200} w={220} h={180}>\n        <geo x={20} y={10} w={140} h={70} />`);
  expect(await count(page)).toBe(8);
});

test("two successive drags before HMR finish at the second position", async ({ page }) => {
  const hmr = await delayHmr(page); const before = fixture(); save(FILE, before);
  await openEditor(page, { pageName: "Diagrams" }); await idle(page); hmr.hold();
  await dragShape(page, K("0.0.0"), 40); await expect.poll(() => read(FILE)).not.toBe(before);
  const first = read(FILE), conflict = conflictResponse(page);
  await dragShape(page, K("0.0.0"), 40);
  const desired = await page.evaluate((key) => (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key).x, K("0.0.0"));
  await conflict; hmr.release();
  await expect.poll(() => read(FILE)).not.toBe(first); await idle(page);
  const tag = slices(read(FILE)).find((s) => s.startsWith("<geo"))!;
  expect(Number(tag.match(/x=\{([-\d.]+)\}/)![1])).toBeCloseTo(desired, 1);
  await reloadEditor(page, { pageName: "Diagrams" });
  expect(await page.evaluate((key) => (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key).x, K("0.0.0"))).toBeCloseTo(desired, 1);
});

test("a text-editor edit between canvas drags is preserved with the second drag", async ({ page }) => {
  save(FILE, fixture()); await openEditor(page, { pageName: "Diagrams" }); await idle(page);
  await dragShape(page, K("0.0.0"), 40); await idle(page);
  save(FILE, read(FILE).replace("w={140}", "w={160}"));
  await expect.poll(() => page.evaluate((key) => (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key)?.props.w, K("0.0.0"))).toBe(160);
  await idle(page); const before = read(FILE);
  await dragShape(page, K("0.0.0"), 40); await expect.poll(() => read(FILE)).not.toBe(before); await idle(page);
  expect(read(FILE)).toContain("w={160}");
  const x = Number(slices(read(FILE)).find((s) => s.startsWith("<geo"))!.match(/x=\{([-\d.]+)\}/)![1]);
  await reloadEditor(page, { pageName: "Diagrams" });
  expect(await page.evaluate((key) => { const s = (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key); return { x: s.x, w: s.props.w }; }, K("0.0.0"))).toEqual({ x, w: 160 });
});

test("two For instances dragged in turn update their shared JSX as on baseline", async ({ page }) => {
  const hmr = await delayHmr(page);
  save(FILE, `/** @solidraw-page-id solidraw-e2e000000000004 */
import {For} from "solid-js"; export const name="Diagrams";
export default function DiagramsPage(){return <><For each={[100,400]}>{i=><frame x={i} y={100} w={250} h={180}><geo x={20} y={10} w={140} h={70}/></frame>}</For></>}`);
  await openEditor(page, { pageName: "Diagrams" }); await idle(page); hmr.hold();
  await dragShape(page, K("0.0"), 40); await expect.poll(() => read(FILE)).not.toContain("x={20}");
  const first = read(FILE), conflict = conflictResponse(page);
  await dragShape(page, K("0.0~1"), 80); await conflict; hmr.release();
  await expect.poll(() => read(FILE)).not.toBe(first); await idle(page);
  expect(await count(page)).toBe(4);
  const sourceX = Number(read(FILE).match(/<geo x=\{([-\d.]+)\}/)![1]);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getCurrentPageShapes().filter((s: any) => s.type === "geo").map((s: any) => s.x))).toEqual([sourceX, sourceX]);
});

test("an external revision conflict is visibly refused and restored, never silently lost", async ({ page }) => {
  const hmr = await delayHmr(page); save(FILE, fixture());
  const loads = await openEditor(page, { pageName: "Diagrams" }); await idle(page); hmr.hold();
  const original = read(FILE);
  await dragShape(page, K("0.0.0"), 40); await expect.poll(() => read(FILE)).not.toBe(original);
  const edited = read(FILE).replace("w={140}", "w={160}"); save(FILE, edited);
  const conflict = conflictResponse(page); await dragShape(page, K("0.0.0"), 40); await conflict; hmr.release();
  await expect(page.getByTestId("scene-error")).toContainText("Source changed outside this canvas"); await idle(page);
  expect(read(FILE)).toBe(edited);
  const sourceX = Number(slices(edited).find((s) => s.startsWith("<geo"))!.match(/x=\{([-\d.]+)\}/)![1]);
  expect(await page.evaluate((key) => { const s = (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key); return { x: s.x, w: s.props.w }; }, K("0.0.0"))).toEqual({ x: sourceX, w: 160 });
  await expectNoReload(page, loads);
});

test("HMR timeout surfaces refusal and reloads the same page from source", async ({ page }) => {
  const hmr = await delayHmr(page); save(FILE, fixture());
  const loads = await openEditor(page, { pageName: "Diagrams" }); await idle(page); hmr.hold();
  const original = read(FILE);
  await dragShape(page, K("0.0.0"), 40); await expect.poll(() => read(FILE)).not.toBe(original);
  const first = read(FILE), conflict = conflictResponse(page);
  await dragShape(page, K("0.0.0"), 40); await conflict;
  await expect(page.getByTestId("scene-error")).toContainText("within 6 seconds", { timeout: 20_000 });
  await expect.poll(() => loads.count, { timeout: 20_000 }).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor?.getCurrentPage().name).catch(() => "loading")).toBe("Diagrams");
  await idle(page); expect(loads.count).toBe(2); expect(read(FILE)).toBe(first);
  const sourceX = Number(slices(first).find((s) => s.startsWith("<geo"))!.match(/x=\{([-\d.]+)\}/)![1]);
  expect(await page.evaluate((key) => (window as any).__solidrawEditor.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === key).x, K("0.0.0"))).toBe(sourceX);
  await page.screenshot({ path: path.join(ARTIFACTS, "t5-refused-hmr-timeout.png") });
});

// A computed prop anywhere in the flushed file refuses the whole batch and
// restores the canvas: the multi-select drag below spans the computed `<geo x>`
// and an ordinary sibling, so this is the stronger keeper for the refusal.
test("a computed-prop refusal rolls back all shapes in the file and restores the canvas", async ({ page }) => {
  const original = fixture().replace('  return <>', '  const fixed = 20;\n  return <>').replace('x={20} y={0}', 'x={fixed} y={0}'); save(FILE, original);
  await openEditor(page, { pageName: "Diagrams" }); await idle(page);
  const a = await shapeId(page, K("0.0.0")), b = await shapeId(page, K("0.1.0"));
  const positions = () => page.evaluate((ids) => { const ed = (window as any).__solidrawEditor; return ids.map((id) => ed.getShapePageTransform(id).applyToPoint({ x: 0, y: 0 })); }, [a, b]);
  const before = await positions();
  await page.evaluate((ids) => { const ed = (window as any).__solidrawEditor; ed.select(...ids); ed.focus(); }, [a, b]);
  const from = await center(page, a); await dragOnCanvas(page, from, { x: from.x + 40, y: from.y });
  await expect(page.getByTestId("scene-error")).toContainText("computed and read-only"); await idle(page);
  expect(read(FILE)).toBe(original); expect(await positions()).toEqual(before);
});

// Undo must reverse the binding edit in both source and canvas. Asserting only
// that the two agree would pass a no-op undo that left the binding in place.
test("Undo after attach removes the binding, and undo after detach restores it", async ({ page }) => {
  save(FILE, fixture()); await openEditor(page, { pageName: "Diagrams" });
  await bind(page, "A", "end", K("0.1.0")); await expect.poll(() => read(FILE)).toMatch(/end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/); await idle(page);
  await focusTldrawApplication(page); await page.keyboard.press("Control+z"); await page.waitForTimeout(2000);
  await expect.poll(() => page.evaluate(() => !(window as any).__solidrawCanvasSyncFlushing?.() && (window as any).__solidrawEditor?.getCurrentPage().name === "Diagrams").catch(() => false), { timeout: 20_000 }).toBe(true); await idle(page);
  expect(read(FILE)).toMatch(/<arrow[^>]*end=\{\{ x:/);
  expect(sourceBoundTerminals(read(FILE))).toBe(0);
  expect(boundTerminals(await arrows(page))).toBe(0);
  expect((await arrows(page)).length).toBe((read(FILE).match(/<arrow\b/g) ?? []).length);

  save(FILE, fixture()); await reloadEditor(page, { pageName: "Diagrams" });
  await bind(page, "A", "end", K("0.1.0")); await expect.poll(() => read(FILE)).toMatch(/end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/); await idle(page);
  await detach(page, "A"); await expect.poll(() => read(FILE)).toMatch(/<arrow[^>]*end=\{\{ x:/); await idle(page);
  await focusTldrawApplication(page); await page.keyboard.press("Control+z"); await page.waitForTimeout(2000);
  await expect.poll(() => page.evaluate(() => !(window as any).__solidrawCanvasSyncFlushing?.() && (window as any).__solidrawEditor?.getCurrentPage().name === "Diagrams").catch(() => false), { timeout: 20_000 }).toBe(true); await idle(page);
  expect(read(FILE)).toMatch(/<arrow[^>]*end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
  expect(sourceBoundTerminals(read(FILE))).toBe(1);
  expect(boundTerminals(await arrows(page))).toBe(1);
  expect((await arrows(page)).length).toBe((read(FILE).match(/<arrow\b/g) ?? []).length);
});

test("canvas binding props round-trip as an object terminal and defaults collapse to a bare ref", async ({ page }) => {
  save(FILE, fixture()); await openEditor(page, { pageName: "Diagrams" });
  const a = await shapeId(page, "A");
  await bind(page, a, "end", K("0.1.0"));
  await expect.poll(() => read(FILE)).toMatch(/end=\{(?:geo0_1_0|\{ to: geo0_1_0,)/);
  await idle(page);

  // A binding prop change (the same call an anchor drag or the elbow snap makes).
  const update = (props: Record<string, unknown>) => page.evaluate(({ a, props }) => {
    const ed = (window as any).__solidrawEditor;
    const binding = ed.getBindingsFromShape(a, "arrow").find((b: any) => b.props.terminal === "end");
    ed.updateBinding({ ...binding, props: { ...binding.props, ...props } });
  }, { a, props });
  await update({ normalizedAnchor: { x: 0.25, y: 0.5 }, isPrecise: true, isExact: true, snap: "edge" });
  await expect.poll(() => read(FILE)).toMatch(/end=\{\{ to: geo0_1_0, normalizedAnchor: \{ x: 0.25, y: 0.5 \}, isExact: true, isPrecise: true, snap: "edge" \}\}/);
  await idle(page);

  // A reload must read the non-default props back from source, not just the ref.
  const bindingProps = () => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const arrow = ed.getCurrentPageShapes().find((s: any) => s.type === "arrow");
    const b = ed.getBindingsFromShape(arrow.id, "arrow").find((x: any) => x.props.terminal === "end");
    return { ...b.props };
  });
  await reloadEditor(page, { pageName: "Diagrams" });
  expect(await bindingProps()).toMatchObject({
    terminal: "end",
    normalizedAnchor: { x: 0.25, y: 0.5 },
    isExact: true,
    isPrecise: true,
    snap: "edge",
  });

  const afterReload = await shapeId(page, "A");
  await page.evaluate(({ a, props }) => {
    const ed = (window as any).__solidrawEditor;
    const binding = ed.getBindingsFromShape(a, "arrow").find((b: any) => b.props.terminal === "end");
    ed.updateBinding({ ...binding, props: { ...binding.props, ...props } });
  }, { a: afterReload, props: { normalizedAnchor: { x: 0.5, y: 0.5 }, isPrecise: false, isExact: false, snap: "none" } });
  await expect.poll(() => read(FILE)).toMatch(/<arrow name="A"[^>]*end=\{geo0_1_0\}/);
  await idle(page);

  await reloadEditor(page, { pageName: "Diagrams" });
  // Defaults were never written, so default props are restored after reload.
  expect(await bindingProps()).toMatchObject({
    terminal: "end",
    normalizedAnchor: { x: 0.5, y: 0.5 },
    isExact: false,
    isPrecise: false,
    snap: "none",
  });
  const live = await arrows(page);
  expect(live).toHaveLength(1);
  expect(live[0]!.bindings).toEqual([{ terminal: "end", target: K("0.1.0") }]);
});
