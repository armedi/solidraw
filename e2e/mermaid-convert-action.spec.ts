/**
 * Real-browser proof for the "Convert to editable shapes" action.
 *
 * Every conversion in this file goes through the UI: a real click selects the
 * diagram, and the action is invoked from the context menu, the on-canvas
 * control or the main menu. Files are inspected on disk, and the canvas is
 * read from the live editor after the ordinary HMR → reconcile path.
 */
import path from "node:path";
import { parse } from "@babel/parser";
import { expect, test, type Page } from "@playwright/test";
import { registerExampleIsolation } from "./example-isolation.ts";
import {
  ARTIFACTS, dragOnCanvas, expectParses, openEditor, read, save,
} from "./helpers.ts";
import { colorDistance, parseCssColor, type Rgb } from "../packages/vite-plugin-solidraw/src/mermaid/convert/color.ts";
import { STYLE_COLORS } from "../packages/vite-plugin-solidraw/src/shared/shapes.ts";

registerExampleIsolation();

const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const EVENTS_FILE = path.resolve("examples/basic/components/Events.tsx");
const PAGE = "Diagrams";
const LABEL = "Convert to editable shapes";
const TOOLBAR = "mermaid-convert-toolbar";
const CONTEXT_ITEM = "context-menu.mermaid-convert";
const MAIN_ITEM = "main-menu.mermaid-convert";
const DIALOG = "mermaid-convert-dialog";

type Bounds = [number, number, number, number];
type RecordedPrimitive = {
  tag: string;
  text: string;
  bbox: Bounds;
  fill: string;
  stroke: string;
  fillVisible: boolean;
  strokeVisible: boolean;
};

function scene(jsx: string, imports = "") {
  return `/** @solidraw-page-id solidraw-e2e000000000004 */\n${imports}export const name = "${PAGE}";\nexport default function Diagrams() { return (<>${jsx}</>); }\n`;
}

function handlerScene(jsx: string) {
  return `import { createSignal } from "solid-js";
/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "${PAGE}";
export default function Diagrams() {
  let diagramRef;
  const [clicks, setClicks] = createSignal(0);
  return (<>${jsx}
    <text x={0} y={620} w={520} text={\`Clicks \${clicks()}\`} />
  </>);
}
`;
}

const COMPLEX_SOURCE = `flowchart LR
  A[Alpha] --> B{Beta}
  B -->|yes| C((Gamma))`;

const COMPLEX_JSX = `
  <rect x={0} y={0} w={240} h={120} color="red" fill="solid" text="Above" />
  <mermaid x={40} y={240} rotation={15} opacity={0.7} ref={diagramRef} onClick={() => setClicks((n) => n + 1)}>{\`${COMPLEX_SOURCE}\`}</mermaid>
  <rect x={0} y={760} w={240} h={120} color="blue" fill="solid" text="Below" />`;

const SIMPLE_SOURCE = `flowchart LR
  A[One] --> B[Two]`;
const SIMPLE_JSX = `<mermaid x={40} y={40} onClick={() => setClicks((n) => n + 1)}>{\`${SIMPLE_SOURCE}\`}</mermaid>`;
const DIALOG_JSX = `<mermaid x={40} y={240}>{\`${COMPLEX_SOURCE}\`}</mermaid>`;

async function openFixture(page: Page, jsx: string, imports = "", count = 1) {
  save(FILE, scene(jsx, imports));
  await openEditor(page, { pageName: PAGE });
  // The initial mount ends with a requestAnimationFrame zoomToFit; let it land
  // before the test computes any screen point.
  await page.waitForTimeout(500);
  await waitForDiagrams(page, count);
}

async function reloadFixture(page: Page, jsx: string, imports = "", count = 1) {
  save(FILE, scene(jsx, imports));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, count);
}

async function waitForDiagrams(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const diagrams = ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid");
    return diagrams.length > 0 && diagrams.every((s: any) => s.props.fontReady && s.props.w > 0);
  }), { timeout: 45_000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().filter((s: any) => s.type === "solidraw-mermaid").length;
  }), { timeout: 45_000 }).toBe(count);
}

type DiagramInfo = { id: string; key: string; stableId: string; file: string; line: number; column: number; x: number; y: number; rotation: number; opacity: number; index: string };

async function diagramInfo(page: Page, key: string): Promise<DiagramInfo> {
  await expect.poll(async () => page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    return Boolean(ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k));
  }, key), { timeout: 30_000 }).toBe(true);
  return page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === k);
    return {
      id: s.id, key: s.meta.solidrawKey, stableId: s.meta.solidrawStableId, file: s.meta.solidrawFile,
      line: s.meta.solidrawLine, column: s.meta.solidrawColumn, x: s.x, y: s.y,
      rotation: s.rotation, opacity: s.opacity, index: s.index,
    };
  }, key);
}

/**
 * Click the canvas after the double-click window has passed. Two clicks on
 * different shapes at the same screen centre would otherwise be a double-click
 * and tldraw would create an empty text shape.
 */
async function clickCanvas(page: Page, at: { x: number; y: number }, button: "left" | "right" = "left") {
  await page.waitForTimeout(520);
  await page.mouse.click(at.x, at.y, { button });
}

/** Zoom to one managed shape, then return a point inside its current screen bounds. */
async function screenCenter(page: Page, key: string) {
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === k);
    if (!s) throw new Error(`shape not found: ${k}`);
    ed.zoomToBounds(ed.getShapePageBounds(s.id), { animation: { duration: 0 }, inset: 170 });
  }, key);
  await page.waitForTimeout(120);
  return page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === k);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, key);
}

async function selectDiagram(page: Page, key: string) {
  const at = await screenCenter(page, key);
  await clickCanvas(page, at);
  await expect(page.getByTestId(TOOLBAR)).toBeVisible({ timeout: 10_000 });
  return at;
}

async function openDialogFromToolbar(page: Page) {
  await page.getByTestId(TOOLBAR).click();
  await expect(page.getByTestId(DIALOG)).toBeVisible({ timeout: 15_000 });
}

async function openDialogFromContextMenu(page: Page, at: { x: number; y: number }) {
  await clickCanvas(page, at, "right");
  await page.getByTestId("context-menu").waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId(CONTEXT_ITEM).click();
  await expect(page.getByTestId(DIALOG)).toBeVisible({ timeout: 15_000 });
}

async function confirmDialog(page: Page) {
  await page.getByTestId("mermaid-convert-confirm").click();
  await expect(page.getByTestId(DIALOG)).toBeHidden({ timeout: 15_000 });
}

/** Wait for the ordinary source → HMR → reconcile path to show the converted group. */
async function waitForConvertedGroup(page: Page, previous: DiagramInfo) {
  await expect.poll(() => read(FILE).includes("<group"), { timeout: 45_000 }).toBe(true);
  await expect.poll(() => page.evaluate(({ stableId, key }) => {
    const ed = (window as any).__solidrawEditor;
    const shapes = ed.getCurrentPageShapes();
    const mermaidLeft = shapes.filter((s: any) => s.type === "solidraw-mermaid" && String(s.meta?.solidrawKey).replace(/~\d+$/, "") === key).length;
    const group = shapes.find((s: any) => s.type === "group" && s.meta?.solidrawStableId === stableId);
    const selected = ed.getSelectedShapeIds();
    return Boolean(group) && mermaidLeft === 0 && selected.length === 1 && selected[0] === group.id;
  }, { stableId: previous.stableId, key: previous.key }), { timeout: 45_000 }).toBe(true);
  return page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    return { id: s.id, x: s.x, y: s.y, rotation: s.rotation, opacity: s.opacity, index: s.index, type: s.type };
  }, previous.stableId);
}

async function canvasSnapshot(page: Page) {
  return page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => ({
      id: s.id, type: s.type, x: s.x, y: s.y, rotation: s.rotation, opacity: s.opacity,
      index: s.index, key: s.meta?.solidrawKey ?? null,
    })).sort((a: any, b: any) => a.id.localeCompare(b.id));
  });
}

async function readoutText(page: Page, prefix: string): Promise<string> {
  return page.evaluate((p) => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "text" && flatten(x.props.richText).startsWith(p));
    return s ? flatten(s.props.richText) : "";
  }, prefix);
}

function union(boxes: Bounds[]): Bounds {
  const x = Math.min(...boxes.map((b) => b[0]));
  const y = Math.min(...boxes.map((b) => b[1]));
  const r = Math.max(...boxes.map((b) => b[0] + b[2]));
  const b = Math.max(...boxes.map((b) => b[1] + b[3]));
  return [x, y, r - x, b - y];
}

function boxError(a: Bounds, b: Bounds): number {
  return Math.max(
    Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]),
    Math.abs(a[0] + a[2] - (b[0] + b[2])), Math.abs(a[1] + a[3] - (b[1] + b[3])),
  );
}

/** Read painted leaves of the exact SVG currently displayed for one diagram. */
async function recordDisplayed(page: Page, shapeId: string): Promise<RecordedPrimitive[]> {
  return page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    const pic = document.querySelector(`[data-mermaid-shape-id="${id}"]`);
    const root = pic?.querySelector("svg") as SVGSVGElement | null;
    if (!root) throw new Error("displayed SVG not found");
    const rootInv = root.getScreenCTM()!.inverse();
    const pageMat = ed.getShapePageTransform(id);
    const painted = (el: Element) => {
      let n: Element | null = el;
      while (n) {
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden" || n.tagName.toLowerCase() === "defs") return false;
        n = n.parentElement;
      }
      if (el.tagName.toLowerCase() === "text") return (el.textContent ?? "").trim().length > 0;
      const cs = getComputedStyle(el);
      return (cs.fill !== "none" && cs.fill !== "" && Number(cs.fillOpacity) > 0) ||
        (cs.stroke !== "none" && cs.stroke !== "" && parseFloat(cs.strokeWidth) > 0 && Number(cs.strokeOpacity) > 0);
    };
    const out: any[] = [];
    for (const el of root.querySelectorAll("rect,circle,ellipse,polygon,polyline,line,path,text")) {
      if (!painted(el)) continue;
      const bb = el.getBBox();
      // getBBox is in the element's own user space, so include the element's
      // transform before mapping back to the SVG root.
      const toRoot = rootInv.multiply(el.getScreenCTM()!);
      const toPage = (x: number, y: number) => {
        const p = new DOMPoint(x, y).matrixTransform(toRoot);
        return pageMat.applyToPoint({ x: p.x, y: p.y });
      };
      const tag = el.tagName.toLowerCase();
      let points: Array<{ x: number; y: number }> = [];
      if (tag === "circle" || tag === "ellipse") {
        const cx = parseFloat(el.getAttribute("cx") || "0"), cy = parseFloat(el.getAttribute("cy") || "0");
        const rx = tag === "circle" ? parseFloat(el.getAttribute("r") || "0") : parseFloat(el.getAttribute("rx") || "0");
        const ry = tag === "circle" ? rx : parseFloat(el.getAttribute("ry") || "0");
        for (let i = 0; i < 64; i++) {
          const a = (i / 64) * Math.PI * 2;
          points.push(toPage(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry));
        }
      } else if (tag === "polygon" || tag === "polyline") {
        const numbers = (el.getAttribute("points") || "").match(/-?(?:\d+\.?\d*|\.\d+)/g)?.map(Number) ?? [];
        for (let i = 0; i + 1 < numbers.length; i += 2) points.push(toPage(numbers[i]!, numbers[i + 1]!));
      } else if (tag === "line") {
        points.push(toPage(parseFloat(el.getAttribute("x1") || "0"), parseFloat(el.getAttribute("y1") || "0")));
        points.push(toPage(parseFloat(el.getAttribute("x2") || "0"), parseFloat(el.getAttribute("y2") || "0")));
      } else if (tag === "path") {
        const length = (el as SVGPathElement).getTotalLength();
        const count = Math.max(2, Math.ceil(length / 2));
        for (let i = 0; i <= count; i++) {
          const p = (el as SVGPathElement).getPointAtLength(Math.min(length, (i / count) * length));
          points.push(toPage(p.x, p.y));
        }
      } else {
        // Rectangles and text are boxes; their real page footprint is the
        // rotated box's four corners.
        points = [
          toPage(bb.x, bb.y), toPage(bb.x + bb.width, bb.y),
          toPage(bb.x, bb.y + bb.height), toPage(bb.x + bb.width, bb.y + bb.height),
        ];
      }
      const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
      const cs = getComputedStyle(el);
      out.push({
        tag, text: (el.textContent ?? "").trim(),
        bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)],
        fill: cs.fill, stroke: cs.stroke,
        fillVisible: cs.fill !== "none" && Number(cs.fillOpacity) > 0 && (tag === "text" || tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "polygon"),
        strokeVisible: cs.stroke !== "none" && parseFloat(cs.strokeWidth || "0") > 0 && Number(cs.strokeOpacity) > 0,
      });
    }
    return out;
  }, shapeId);
}

async function convertedLeaves(page: Page, stableId: string) {
  return page.evaluate((sid) => {
    const ed = (window as any).__solidrawEditor;
    const flatten = (rt: any) => (rt?.content ?? []).flatMap((b: any) => (b.content ?? []).map((c: any) => c.text ?? "")).join("");
    return ed.getCurrentPageShapes()
      .filter((s: any) => typeof s.meta?.solidrawStableId === "string" && s.meta.solidrawStableId.startsWith(`${sid}.`))
      .map((s: any) => {
        const b = ed.getShapePageBounds(s.id);
        return { id: s.id, type: s.type, bounds: [b.x, b.y, b.w, b.h], text: s.type === "text" ? flatten(s.props.richText) : "", color: s.props.color ?? null, fill: s.props.fill ?? null, geo: s.props.geo ?? null };
      });
  }, stableId);
}

function normalizeText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/** Count the direct `<group>` children of the page's returned JSX. */
function topLevelGroupCount(source: string): number {
  const ast = parse(source, { sourceType: "module", plugins: ["jsx", "typescript"] }) as any;
  const fn = ast.program.body.find((node: any) => node.type === "ExportDefaultDeclaration")?.declaration;
  const returned = fn?.body?.body?.find((node: any) => node.type === "ReturnStatement")?.argument;
  const children = returned?.type === "JSXFragment" ? returned.children : [returned];
  return children.filter((node: any) => node?.type === "JSXElement" && node.openingElement.name.name === "group").length;
}

async function expectContentAtRecordedPositions(page: Page, previous: DiagramInfo, recorded: RecordedPrimitive[]) {
  const leaves = await convertedLeaves(page, previous.stableId);
  expect(leaves.length).toBeGreaterThan(0);
  const sourceAll = union(recorded.map((r) => r.bbox));
  const sourceNoText = union(recorded.filter((r) => r.tag !== "text").map((r) => r.bbox));
  const all = union(leaves.map((l: any) => l.bounds));
  const noText = union(leaves.filter((l: any) => l.type !== "text").map((l: any) => l.bounds));
  expect(boxError(noText, sourceNoText), `non-text union ${JSON.stringify({ sourceNoText, noText, recorded: recorded.map((r) => [r.tag, r.bbox]), leaves })}`).toBeLessThanOrEqual(1.5);
  expect(boxError(all, sourceAll), `content union ${JSON.stringify({ sourceAll, all })}`).toBeLessThanOrEqual(3);

  for (const source of recorded.filter((r) => r.tag === "text")) {
    const cx = source.bbox[0] + source.bbox[2] / 2;
    const cy = source.bbox[1] + source.bbox[3] / 2;
    const matches = leaves.filter((l: any) => l.type === "text" && normalizeText(l.text) === normalizeText(source.text));
    expect(matches.length, `text leaf for "${source.text}"`).toBeGreaterThan(0);
    const distance = Math.min(...matches.map((l: any) => {
      const lx = l.bounds[0] + l.bounds[2] / 2;
      const ly = l.bounds[1] + l.bounds[3] / 2;
      return Math.hypot(cx - lx, cy - ly);
    }));
    expect(distance, `text position for "${source.text}"`).toBeLessThanOrEqual(3);
  }

  // Larger filled/outlined primitives must have native content under them.
  for (const source of recorded.filter((r) => ["rect", "circle", "ellipse", "polygon"].includes(r.tag) && r.bbox[2] * r.bbox[3] > 200)) {
    const cx = source.bbox[0] + source.bbox[2] / 2;
    const cy = source.bbox[1] + source.bbox[3] / 2;
    const covered = leaves.some((l: any) => l.type !== "group" &&
      cx >= l.bounds[0] - 2 && cx <= l.bounds[0] + l.bounds[2] + 2 &&
      cy >= l.bounds[1] - 2 && cy <= l.bounds[1] + l.bounds[3] + 2);
    expect(covered, `content over ${source.tag} at ${JSON.stringify(source.bbox)}`).toBe(true);
  }

  // Every painted source primitive is inside (or touches) the converted content.
  for (const source of recorded) {
    const sx = source.bbox[0] + source.bbox[2] / 2;
    const sy = source.bbox[1] + source.bbox[3] / 2;
    const inside = sx >= all[0] - 2 && sx <= all[0] + all[2] + 2 && sy >= all[1] - 2 && sy <= all[1] + all[3] + 2;
    expect(inside, `painted ${source.tag} ${JSON.stringify(source.bbox)} inside converted content`).toBe(true);
  }
}

function toast(page: Page, title: string) {
  return page.locator(".tlui-toast__container").filter({ hasText: title }).last();
}

async function expectErrorToast(page: Page, title: string, pattern: RegExp) {
  const t = toast(page, title);
  await expect(t).toBeVisible({ timeout: 20_000 });
  await expect(t.locator(".tlui-toast__description")).toContainText(pattern, { timeout: 20_000 });
  return t;
}

/** Screenshot after tldraw's dialog, toolbar and toast entrance animations finish. */
async function shot(page: Page, name: string) {
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(ARTIFACTS, name) });
}

async function dialogContentWidth(page: Page): Promise<number> {
  return page.getByTestId(DIALOG).evaluate((el) =>
    (el.closest(".tlui-dialog__content") as HTMLElement).getBoundingClientRect().width);
}

/** Raw report identifiers and internal option names must never reach the dialog. */
const RAW_REPORT_LANGUAGE =
  /textShadowLod|\bPele\b|palette|stroke-width|gradient-fill|clip-path|\bmask\b|\bfilter\b|\blink\b|\balpha\b|fill-stroke-split|text-outline|text-colour|fill-outline-split|draw-fill|rounded-corners|ellipse-transform|rect-transform|edge-label-stacking|native-arrowheads|marker-arrowhead/i;

async function closeDialogIfOpen(page: Page) {
  if (await page.getByTestId("mermaid-convert-cancel").isVisible().catch(() => false)) {
    await page.getByTestId("mermaid-convert-cancel").click();
    await expect(page.getByTestId(DIALOG)).toBeHidden();
  }
}

async function readShapeMeta(page: Page, shapeId: string) {
  return page.evaluate((id) => {
    const s = (window as any).__solidrawEditor.getShape(id);
    return s ? { meta: s.meta, type: s.type } : null;
  }, shapeId);
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

test("the action is offered only for exactly one selected diagram", async ({ page }) => {
  test.setTimeout(180_000);
  await openFixture(page, `
    <rect x={0} y={0} w={240} h={120} color="red" fill="solid" text="Other" />
    <mermaid x={40} y={700}>{\`${COMPLEX_SOURCE}\`}</mermaid>
    <mermaid x={700} y={700}>{\`${SIMPLE_SOURCE}\`}</mermaid>
  `, "", 2);
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);

  // The shape context menu works on an unselected diagram: tldraw selects the
  // shape on right-click and the item is offered for that single selection.
  const unselected = await screenCenter(page, "pages/diagrams.tsx#1");
  await clickCanvas(page, unselected, "right");
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId(CONTEXT_ITEM)).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds().length)).toBe(1);

  const other = await screenCenter(page, "pages/diagrams.tsx#0");
  await clickCanvas(page, other);
  await page.waitForTimeout(250);
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);

  const first = await selectDiagram(page, "pages/diagrams.tsx#1");
  await expect(page.getByTestId(TOOLBAR)).toHaveText(LABEL);
  await shot(page, "mermaid-convert-control.png");

  const second = await screenCenter(page, "pages/diagrams.tsx#2");
  await page.keyboard.down("Shift");
  await clickCanvas(page, second);
  await page.keyboard.up("Shift");
  await page.waitForTimeout(250);
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);

  const firstAgain = await screenCenter(page, "pages/diagrams.tsx#1");
  await clickCanvas(page, firstAgain);
  await page.waitForTimeout(250);
  await expect(page.getByTestId(TOOLBAR)).toBeVisible();
  await clickCanvas(page, firstAgain, "right");
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId(CONTEXT_ITEM)).toBeVisible();
  await expect(page.getByTestId(CONTEXT_ITEM)).toHaveText(LABEL);
  await shot(page, "mermaid-convert-context-menu.png");
  await page.keyboard.press("Escape");

  await page.getByTestId("main-menu.button").click();
  await expect(page.getByTestId(MAIN_ITEM)).toBeVisible();
  await expect(page.getByTestId(MAIN_ITEM)).toHaveText(LABEL);
  await shot(page, "mermaid-convert-main-menu.png");
  await page.keyboard.press("Escape");

  const otherAgain = await screenCenter(page, "pages/diagrams.tsx#0");
  await clickCanvas(page, otherAgain);
  await page.waitForTimeout(250);
  await clickCanvas(page, otherAgain, "right");
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId(CONTEXT_ITEM)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// Confirmation dialog
// ---------------------------------------------------------------------------

test("the dialog reports aggregated changes and Cancel or Escape write nothing", async ({ page }) => {
  test.setTimeout(180_000);
  await openFixture(page, DIALOG_JSX, "", 1);
  const original = read(FILE);
  const canvasBefore = await canvasSnapshot(page);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  await selectDiagram(page, info.key);
  await openDialogFromToolbar(page);

  const dialogText = await page.getByTestId(DIALOG).innerText();
  expect(dialogText).toContain("replaces this Mermaid diagram's source");
  expect(dialogText).toContain("pages/diagrams.tsx");
  expect(dialogText).toContain("ordinary shapes");
  expect(dialogText).toContain("removes Mermaid editing for this diagram");
  expect(dialogText).toContain("appearance may change");
  expect(dialogText).not.toMatch(/undo/i);
  expect(dialogText).not.toMatch(RAW_REPORT_LANGUAGE);
  expect(dialogText).not.toContain("×");

  const width = await dialogContentWidth(page);
  expect(width, "desktop dialog width").toBeGreaterThanOrEqual(480);
  expect(width, "desktop dialog width").toBeLessThanOrEqual(560);

  const rows = await page.locator("[data-kind]").evaluateAll((els) => els.map((el) => ({
    kind: (el as HTMLElement).dataset.kind,
    count: Number((el as HTMLElement).dataset.count),
    text: (el.textContent ?? "").trim(),
  })));
  const kinds = rows.map((row) => row.kind);
  expect(new Set(kinds).size).toBe(kinds.length);
  const byKind = Object.fromEntries(rows.map((row) => [row.kind!, row]));
  expect(byKind["text-outline"], JSON.stringify(rows)).toEqual({
    kind: "text-outline",
    count: 4,
    text: "4 text labels get the thin outline tldraw draws around all text.",
  });
  expect(byKind["rounded-corners"], JSON.stringify(rows)).toEqual({
    kind: "rounded-corners",
    count: 1,
    text: "1 rounded corner becomes square.",
  });
  expect(byKind["fill-outline-split"], JSON.stringify(rows)).toEqual({
    kind: "fill-outline-split",
    count: 1,
    text: "1 filled shape is drawn as a fill plus a separate outline.",
  });
  expect(byKind["edge-label-stacking"], JSON.stringify(rows)).toEqual({
    kind: "edge-label-stacking",
    count: 1,
    text: "1 edge label is a separate shape, so moving the edge does not move it.",
  });
  const notes = await page.getByTestId("mermaid-convert-note").allInnerTexts();
  expect(notes.join("\n")).toContain("Arrows are not attached to the shapes they connect");
  expect(notes.join("\n")).toContain("Labels are separate text shapes");
  expect(notes.join("\n")).toContain("Colours, fonts and line widths are close");
  expect(notes.join("\n")).toContain("The new group is only as large as its shapes");
  expect(notes.join("\n")).not.toMatch(RAW_REPORT_LANGUAGE);
  await shot(page, "mermaid-convert-dialog.png");

  await page.getByTestId("mermaid-convert-cancel").click();
  await expect(page.getByTestId(DIALOG)).toBeHidden();
  expect(read(FILE)).toBe(original);
  expect(await canvasSnapshot(page)).toEqual(canvasBefore);
  expect(read(FILE)).toContain("<mermaid");

  if (!(await page.getByTestId(TOOLBAR).count())) await selectDiagram(page, info.key);
  await openDialogFromToolbar(page);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(DIALOG)).toBeHidden();
  expect(read(FILE)).toBe(original);
  expect(await canvasSnapshot(page)).toEqual(canvasBefore);
  expect(read(FILE)).not.toContain("<group");

  // A long report uses the dialog body's scroll area, and the dialog narrows
  // with the viewport instead of running edge to edge.
  if (!(await page.getByTestId(TOOLBAR).count())) await selectDiagram(page, info.key);
  await openDialogFromToolbar(page);
  await page.setViewportSize({ width: 500, height: 520 });
  await page.waitForTimeout(250);
  const narrowWidth = await dialogContentWidth(page);
  expect(narrowWidth, "narrow dialog width").toBeLessThanOrEqual(480);
  expect(narrowWidth, "narrow dialog width").toBeGreaterThanOrEqual(300);
  await shot(page, "mermaid-convert-dialog-long.png");
  const scroll = await page.getByTestId(DIALOG).evaluate((el) => {
    const body = el.closest(".tlui-dialog__body") as HTMLElement;
    const before = body.scrollTop;
    body.scrollTop = 120;
    return {
      overflow: getComputedStyle(body).overflowY,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      before,
      after: body.scrollTop,
    };
  });
  expect(scroll.overflow).toBe("auto");
  expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
  expect(scroll.after).toBeGreaterThan(scroll.before);
  await page.getByTestId("mermaid-convert-cancel").click();
  await page.setViewportSize({ width: 1400, height: 900 });
});

// ---------------------------------------------------------------------------
// Conversion through both UI routes
// ---------------------------------------------------------------------------

test("context-menu conversion preserves attributes, z-order, geometry, handlers and ordinary content", async ({ page }) => {
  test.setTimeout(240_000);
  save(FILE, handlerScene(COMPLEX_JSX));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);

  const original = read(FILE);
  const info = await diagramInfo(page, "pages/diagrams.tsx#1");
  const recorded = await recordDisplayed(page, info.id);
  const beforeOrder = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const pageId = ed.getCurrentPageId();
    const byIndex = (a: any, b: any) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);
    return ed.getCurrentPageShapes().filter((s: any) => s.parentId === pageId).sort(byIndex)
      .map((s: any) => ({ key: s.meta?.solidrawKey ?? null, type: s.type }));
  });
  const at = await selectDiagram(page, info.key);
  await openDialogFromContextMenu(page, at);
  await shot(page, "mermaid-convert-dialog-context.png");
  await confirmDialog(page);
  const group = await waitForConvertedGroup(page, info);

  const source = expectParses(FILE);
  expect(source).not.toContain("<mermaid");
  expect(source).not.toMatch(new RegExp(COMPLEX_SOURCE.split("\n")[0]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  expect(source).toContain("<group");
  expect(source).toContain("x={40}");
  expect(source).toContain("y={240}");
  expect(source).toContain("rotation={15}");
  expect(source).toContain("opacity={0.7}");
  expect(source).toContain("ref={diagramRef}");
  expect(source).toContain("onClick={");
  expect(source).not.toMatch(/code=|source=/);
  expect(source).not.toMatch(/converted/i);

  expect(group.type).toBe("group");
  expect(group.x).toBeCloseTo(info.x, 3);
  expect(group.y).toBeCloseTo(info.y, 3);
  expect(group.rotation).toBeCloseTo(info.rotation, 6);
  expect(group.opacity).toBeCloseTo(info.opacity, 6);

  const afterOrder = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const pageId = ed.getCurrentPageId();
    const byIndex = (a: any, b: any) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0);
    return ed.getCurrentPageShapes().filter((s: any) => s.parentId === pageId).sort(byIndex)
      .map((s: any) => ({ key: s.meta?.solidrawKey ?? null, type: s.type }));
  });
  expect(afterOrder.map((s: any) => s.key)).toEqual(beforeOrder.map((s: any) => s.key));
  expect(afterOrder.map((s: any) => s.type)).toEqual(beforeOrder.map((s: any) => s.type === "solidraw-mermaid" ? "group" : s.type));

  await expectContentAtRecordedPositions(page, info, recorded);
  await shot(page, "mermaid-convert-after.png");

  const meta = await readShapeMeta(page, group.id);
  expect(meta?.type).toBe("group");
  const metaKeys = Object.keys(meta!.meta ?? {});
  expect(metaKeys.every((key) => key.startsWith("solidraw"))).toBe(true);
  expect(metaKeys.join("|")).not.toMatch(/converted/i);

  // The action is no longer offered for the group.
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);
  const groupCenter = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawStableId === stableId);
    const b = ed.getShapePageBounds(s.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, info.stableId);
  await clickCanvas(page, groupCenter, "right");
  await expect(page.getByTestId("context-menu")).toBeVisible();
  await expect(page.getByTestId(CONTEXT_ITEM)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);

  // A handler on the old <mermaid> now lives on the <group> and bubbles from a child.
  const nodeCenter = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const leaf = ed.getCurrentPageShapes().find((s: any) =>
      typeof s.meta?.solidrawStableId === "string" &&
      s.meta.solidrawStableId.startsWith(`${stableId}.`) &&
      s.type === "geo" && s.props.w > 20 && s.props.h > 20);
    if (!leaf) return null;
    const b = ed.getShapePageBounds(leaf.id);
    return ed.pageToScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  }, info.stableId);
  expect(nodeCenter).toBeTruthy();
  expect(await readoutText(page, "Clicks ")).toBe("Clicks 0");
  await clickCanvas(page, nodeCenter!);
  await expect.poll(() => readoutText(page, "Clicks "), { timeout: 10_000 }).toBe("Clicks 1");
  await page.evaluate(() => {
    (window as any).__solidrawEditor.zoomToFit({ animation: { duration: 0 }, inset: 80 });
  });
  await shot(page, "mermaid-convert-handler.png");

  expect(read(FILE)).toBe(source);
  expect(source).not.toBe(original);
});

test("the on-canvas control converts a diagram and is keyboard accessible", async ({ page }) => {
  test.setTimeout(180_000);
  save(FILE, handlerScene(SIMPLE_JSX));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  await selectDiagram(page, info.key);
  const button = page.getByTestId(TOOLBAR);
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId(DIALOG)).toBeVisible({ timeout: 15_000 });
  await confirmDialog(page);
  const group = await waitForConvertedGroup(page, info);
  expect(group.type).toBe("group");
  expect(read(FILE)).toContain("<group");
  expect(read(FILE)).not.toContain("<mermaid");
  await shot(page, "mermaid-convert-control-conversion.png");
});

// ---------------------------------------------------------------------------
// Pending canvas write-back
// ---------------------------------------------------------------------------

test("pending drag write-back is flushed before conversion uses the tag position", async ({ page }) => {
  test.setTimeout(240_000);
  save(FILE, handlerScene(`<mermaid x={40} y={40} onClick={() => setClicks((n) => n + 1)}>{\`${SIMPLE_SOURCE}\`}</mermaid>`));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");

  let releasePatch!: () => void;
  const patchGate = new Promise<void>((resolve) => { releasePatch = resolve; });
  let patchSeen = false;
  // Canvas write-back posts one applySourceBatch per file and flush.
  await page.route("**/__solidraw/api/applySourceBatch", async (route) => {
    patchSeen = true;
    await patchGate;
    await route.continue();
  });
  try {
    const from = await selectDiagram(page, info.key);
    await dragOnCanvas(page, from, { x: from.x + 160, y: from.y + 120 });
    const dragged = await page.evaluate((key) => {
      const ed = (window as any).__solidrawEditor;
      const s = ed.getCurrentPageShapes().find((x: any) => x.meta?.solidrawKey === key);
      return { x: s.x, y: s.y };
    }, info.key);

    await page.getByTestId(TOOLBAR).click();
    await expect.poll(() => patchSeen, { timeout: 10_000 }).toBe(true);
    // The dialog must not open while the write-back is still in flight.
    await page.waitForTimeout(500);
    await expect(page.getByTestId(DIALOG)).toHaveCount(0);
    releasePatch();
    await expect(page.getByTestId(DIALOG)).toBeVisible({ timeout: 15_000 });
    await confirmDialog(page);
    const group = await waitForConvertedGroup(page, { ...info, x: dragged.x, y: dragged.y });

    expect(group.x).toBeCloseTo(dragged.x, 1);
    expect(group.y).toBeCloseTo(dragged.y, 1);
    const source = expectParses(FILE);
    const groupTag = source.match(/<group[^>]*>/)?.[0] ?? "";
    expect(groupTag).toContain(`x={${Number(dragged.x.toFixed(2))}}`);
    expect(groupTag).toContain(`y={${Number(dragged.y.toFixed(2))}}`);
    expect(source).not.toContain("<mermaid");
    await shot(page, "mermaid-convert-drag-writeback.png");
  } finally {
    releasePatch();
    await page.unroute("**/__solidraw/api/applySourceBatch");
  }
});

// ---------------------------------------------------------------------------
// Stale source while the dialog is open
// ---------------------------------------------------------------------------

test("a source edit while the dialog is open never writes the stale layout", async ({ page }) => {
  test.setTimeout(180_000);
  save(FILE, scene(`<mermaid x={40} y={40}>{\`flowchart LR
  A[Alpha] --> B[Beta]\`}</mermaid>`));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  await selectDiagram(page, info.key);
  await openDialogFromToolbar(page);

  save(FILE, read(FILE).replace("B[Beta]", "B[Changed]"));
  await confirmDialog(page);

  // Either the server rejects the stale expected source, the pre-flight sees
  // the file/canvas mismatch, or HMR refreshes the picture and the action
  // reopens the confirmation with the new result. All three must write nothing.
  await expect.poll(async () => {
    const descriptions = await page.locator(".tlui-toast__description").allInnerTexts();
    if (descriptions.some((text) => /source changed|caught up|changed/i.test(text))) return "message";
    if (await page.getByTestId(DIALOG).isVisible().catch(() => false)) return "dialog";
    return "waiting";
  }, { timeout: 20_000 }).not.toBe("waiting");
  await closeDialogIfOpen(page);
  const unchanged = read(FILE);
  expect(unchanged).toContain("<mermaid");
  expect(unchanged).toContain("B[Changed]");
  expect(unchanged).not.toContain("<group");
  await page.waitForTimeout(1500);
  expect(read(FILE)).toBe(unchanged);
  await expect.poll(() => page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const host = document.querySelector("[data-mermaid-shape-id]");
    return Boolean(ed.getCurrentPageShapes().find((s: any) => s.type === "solidraw-mermaid") && host?.textContent?.includes("Changed"));
  }), { timeout: 25_000 }).toBe(true);
  await shot(page, "mermaid-convert-stale-dialog.png");
});

// ---------------------------------------------------------------------------
// Transport failures
// ---------------------------------------------------------------------------

for (const mode of ["500", "abort"] as const) {
  test(`a ${mode === "500" ? "500 response" : "request aborted before the server"} changes nothing`, async ({ page }) => {
    test.setTimeout(180_000);
    save(FILE, handlerScene(SIMPLE_JSX));
    await openEditor(page, { pageName: PAGE });
    await page.waitForTimeout(500);
    await waitForDiagrams(page, 1);
    const info = await diagramInfo(page, "pages/diagrams.tsx#0");
    const original = read(FILE);
    const canvasBefore = await canvasSnapshot(page);
    let calls = 0;
    await page.route("**/__solidraw/api/convertMermaidToShapes", async (route) => {
      calls++;
      if (mode === "500") await route.fulfill({ status: 500, contentType: "text/plain", body: "conversion server exploded" });
      else await route.abort("failed");
    });
    try {
      await selectDiagram(page, info.key);
      await openDialogFromToolbar(page);
      await confirmDialog(page);
      await expectErrorToast(page, "Conversion failed", /Nothing was converted/i);
      expect(calls).toBe(1);
      expect(read(FILE)).toBe(original);
      expect(await canvasSnapshot(page)).toEqual(canvasBefore);
      expect(read(FILE)).toContain("<mermaid");
      expect(read(FILE)).not.toContain("<group");
      await shot(page, `mermaid-convert-failure-${mode}.png`);
    } finally {
      await page.unroute("**/__solidraw/api/convertMermaidToShapes");
    }
  });
}

test("a lost response resolves the outcome through the status call", async ({ page }) => {
  test.setTimeout(180_000);
  save(FILE, handlerScene(SIMPLE_JSX));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  let calls = 0;
  await page.route("**/__solidraw/api/convertMermaidToShapes", async (route) => {
    calls++;
    await route.fetch();
    await route.abort("failed");
  });
  try {
    await selectDiagram(page, info.key);
    await openDialogFromToolbar(page);
    await confirmDialog(page);
    const group = await waitForConvertedGroup(page, info);
    expect(group.type).toBe("group");
    expect(calls).toBe(1);
    expect(read(FILE)).toContain("<group");
    expect(read(FILE)).not.toContain("<mermaid");
    await expect(toast(page, "Conversion status unknown")).toHaveCount(0);
    await shot(page, "mermaid-convert-lost-response.png");
  } finally {
    await page.unroute("**/__solidraw/api/convertMermaidToShapes");
  }
});

// ---------------------------------------------------------------------------
// Double invocation
// ---------------------------------------------------------------------------

test("a second invocation while in flight cannot start a second conversion", async ({ page }) => {
  test.setTimeout(180_000);
  save(FILE, handlerScene(SIMPLE_JSX));
  await openEditor(page, { pageName: PAGE });
  await page.waitForTimeout(500);
  await waitForDiagrams(page, 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/__solidraw/api/convertMermaidToShapes", async (route) => {
    calls++;
    await gate;
    await route.continue();
  });
  try {
    const at = await selectDiagram(page, info.key);
    await openDialogFromToolbar(page);
    await confirmDialog(page);
    await expect(toast(page, "Converting diagram…")).toBeVisible({ timeout: 10_000 });
    const button = page.getByTestId(TOOLBAR);
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(button).toHaveText("Converting…");
    await shot(page, "mermaid-convert-in-flight.png");

    await clickCanvas(page, at, "right");
    await expect(page.getByTestId("context-menu")).toBeVisible();
    await expect(page.getByTestId(CONTEXT_ITEM)).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect(calls).toBe(1);

    release();
    const group = await waitForConvertedGroup(page, info);
    expect(group.type).toBe("group");
    expect(calls).toBe(1);
  } finally {
    release();
    await page.unroute("**/__solidraw/api/convertMermaidToShapes");
  }
});

// ---------------------------------------------------------------------------
// Blocked cases
// ---------------------------------------------------------------------------

test("blocked diagrams explain why and change nothing", async ({ page }) => {
  test.setTimeout(300_000);

  const expectBlocked = async (args: {
    jsx: string;
    title: string;
    pattern: RegExp;
    screenshot: string;
    imports?: string;
    count?: number;
    eventsFile?: boolean;
  }) => {
    if (!args.eventsFile) await reloadFixture(page, args.jsx, args.imports ?? "", args.count ?? 1);
    else {
      await openEditor(page, { pageName: "Events" });
      await expect.poll(() => page.evaluate(() => {
        const ed = (window as any).__solidrawEditor;
        return ed.getCurrentPageShapes().filter((x: any) => x.type === "solidraw-mermaid").length;
      }), { timeout: 45_000 }).toBeGreaterThan(0);
    }
    const before = args.eventsFile ? read(EVENTS_FILE) : read(FILE);
    const beforeCanvas = await canvasSnapshot(page);
    const info = await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
      return { key: s.meta.solidrawKey };
    });
    await selectDiagram(page, info.key);
    await page.getByTestId(TOOLBAR).click();
    await expectErrorToast(page, args.title, args.pattern);
    await expect(page.getByTestId(DIALOG)).toHaveCount(0);
    expect(args.eventsFile ? read(EVENTS_FILE) : read(FILE)).toBe(before);
    expect(await canvasSnapshot(page)).toEqual(beforeCanvas);
    await shot(page, args.screenshot);
  };

  await expectBlocked({
    jsx: `<mermaid x={40} y={40}>{\`flowchart LR
  A[Broken\`}</mermaid>`,
    title: "Cannot convert diagram",
    pattern: /render error.*Fix the Mermaid source first/i,
    screenshot: "mermaid-convert-blocked-render-error.png",
  });

  await expectBlocked({
    jsx: "",
    title: "Cannot convert diagram",
    pattern: /reusable component/i,
    screenshot: "mermaid-convert-blocked-component.png",
    eventsFile: true,
  });

  await expectBlocked({
    jsx: `{[0, 1].map((i) => (
      <mermaid x={40 + i * 700} y={40}>{\`${SIMPLE_SOURCE}\`}</mermaid>
    ))}`,
    title: "Cannot convert diagram",
    pattern: /renders 2 diagram instances.*change all of them/i,
    screenshot: "mermaid-convert-blocked-loop.png",
    count: 2,
  });

  await expectBlocked({
    jsx: `<mermaid x={40} y={40}>{makeSource()}</mermaid>`,
    imports: `function makeSource() { return "${SIMPLE_SOURCE.replace(/\n/g, "\\n").replace(/"/g, '\\"')}"; }\n`,
    title: "Cannot convert diagram",
    pattern: /source is computed/i,
    screenshot: "mermaid-convert-blocked-dynamic.png",
  });

  await expectBlocked({
    jsx: `<mermaid {...MERMAID_PROPS}>{\`${SIMPLE_SOURCE}\`}</mermaid>`,
    imports: `const MERMAID_PROPS = { x: 40, y: 40 };\n`,
    title: "Cannot convert diagram",
    pattern: /spreads props/i,
    screenshot: "mermaid-convert-blocked-spread.png",
  });

  await expectBlocked({
    jsx: `<mermaid x={40} y={40}>{\`sequenceDiagram
  title Only a title\`}</mermaid>`,
    title: "Cannot convert diagram",
    pattern: /single native shape/i,
    screenshot: "mermaid-convert-blocked-single-shape.png",
  });

  // Page capacity: mutate the public options object for this editor session.
  await reloadFixture(page, `<mermaid x={40} y={40}>{\`${SIMPLE_SOURCE}\`}</mermaid>`, "", 1);
  const beforeCapacity = read(FILE);
  const beforeCapacityCanvas = await canvasSnapshot(page);
  await page.evaluate(() => {
    const options = (window as any).__solidrawEditor.options as { maxShapesPerPage: number };
    options.maxShapesPerPage = 1;
  });
  const capacityInfo = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) => x.type === "solidraw-mermaid");
    return { key: s.meta.solidrawKey };
  });
  await selectDiagram(page, capacityInfo.key);
  await page.getByTestId(TOOLBAR).click();
  await expectErrorToast(page, "Cannot convert diagram", /limit of 1/);
  await expect(page.getByTestId(DIALOG)).toHaveCount(0);
  expect(read(FILE)).toBe(beforeCapacity);
  expect(await canvasSnapshot(page)).toEqual(beforeCapacityCanvas);
  await shot(page, "mermaid-convert-blocked-capacity.png");
});

// ---------------------------------------------------------------------------
// Representative diagram types
// ---------------------------------------------------------------------------

test("flowchart, sequence, class and pie convert end to end through the UI", async ({ page }) => {
  test.setTimeout(300_000);
  const sources = [
    `flowchart LR
  A[Start] --> B{Decide}
  B -->|yes| C((Done))`,
    `sequenceDiagram
  actor User
  participant Site
  User->>Site: Request
  Site-->>User: Response`,
    `classDiagram
  class Animal {
    +String name
    +eat()
  }
  class Dog
  Animal <|-- Dog`,
    `pie title Pets
  "Dogs" : 3
  "Cats" : 2`,
  ];
  const jsx = sources.map((source, i) => `<mermaid x={${i * 1400}} y={40}>{\`${source}\`}</mermaid>`).join("\n");
  await openFixture(page, jsx, "", 4);

  for (let i = 0; i < sources.length; i++) {
    const key = `pages/diagrams.tsx#${i}`;
    const info = await diagramInfo(page, key);
    await selectDiagram(page, key);
    await openDialogFromToolbar(page);
    await confirmDialog(page);
    await waitForConvertedGroup(page, info);
    expectParses(FILE);
    expect(read(FILE)).not.toContain(sources[i]!);
  }

  const source = expectParses(FILE);
  expect(source).not.toContain("<mermaid");
  expect(topLevelGroupCount(source)).toBe(4);
  await shot(page, "mermaid-convert-representative-types.png");
});

// ---------------------------------------------------------------------------
// Locked diagrams
// ---------------------------------------------------------------------------

test("a locked diagram cannot be selected, so the action is not offered", async ({ page }) => {
  test.setTimeout(180_000);
  await openFixture(page, `<mermaid x={40} y={40} isLocked>{\`${SIMPLE_SOURCE}\`}</mermaid>`, "", 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");
  const at = await screenCenter(page, info.key);
  await clickCanvas(page, at);
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds())).toEqual([]);
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);
  await page.keyboard.press("Control+a");
  await page.waitForTimeout(250);
  const selected = await page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds());
  expect(selected).not.toContain(info.id);
  await expect(page.getByTestId(TOOLBAR)).toHaveCount(0);
  expect(read(FILE)).toContain("<mermaid");
  await shot(page, "mermaid-convert-locked.png");
});

// ---------------------------------------------------------------------------
// Dark mode
// ---------------------------------------------------------------------------

function rgb(value: string): Rgb | null {
  const parsed = parseCssColor(value);
  return parsed ? { r: parsed.r, g: parsed.g, b: parsed.b } : null;
}

async function nearestColorName(page: Page, value: string): Promise<string | null> {
  const theme = await page.evaluate(() => (window as any).__solidrawConvertTheme());
  const target = rgb(value);
  if (!target) return null;
  let best: { name: string; distance: number } | null = null;
  for (const name of STYLE_COLORS) {
    const solid = rgb((theme[name] as { solid: string }).solid);
    if (!solid) continue;
    const distance = colorDistance(target, solid);
    if (!best || distance < best.distance) best = { name, distance };
  }
  return best?.name ?? null;
}

test("dark mode keeps the control and dialog legible and converts with the dark palette", async ({ page }) => {
  test.setTimeout(240_000);
  await openFixture(page, `<mermaid x={40} y={40}>{\`${COMPLEX_SOURCE.replace("A[Alpha]", "A[Light]")}\`}</mermaid>`, "", 1);
  const info = await diagramInfo(page, "pages/diagrams.tsx#0");

  // Switch through the real tldraw menu: main menu → Preferences → theme → Dark.
  await page.getByTestId("main-menu.button").click();
  await page.getByTestId("main-menu-sub.preferences-button").click();
  await page.getByTestId("main-menu-sub.help menu color-scheme-button").click();
  await page.getByRole("menuitemcheckbox", { name: "Dark" }).click();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
  await expect.poll(() => page.evaluate(() => (window as any).__solidrawEditor.user.getIsDarkMode())).toBe(true);

  const recorded = await recordDisplayed(page, info.id);
  const textFills = [...new Set(recorded.filter((r) => r.tag === "text").map((r) => r.fill))];
  const expectedNames = new Set<string>();
  for (const fill of textFills) {
    const name = await nearestColorName(page, fill);
    if (name) expectedNames.add(name);
  }
  expect(expectedNames.size).toBeGreaterThan(0);

  await selectDiagram(page, info.key);
  await expect(page.getByTestId(TOOLBAR)).toHaveText(LABEL);
  await shot(page, "mermaid-convert-dark-control.png");
  await openDialogFromToolbar(page);
  const darkWidth = await dialogContentWidth(page);
  expect(darkWidth, "dark dialog width").toBeGreaterThanOrEqual(480);
  expect(darkWidth, "dark dialog width").toBeLessThanOrEqual(560);
  const darkText = await page.getByTestId(DIALOG).innerText();
  expect(darkText).not.toMatch(RAW_REPORT_LANGUAGE);
  expect(darkText).not.toContain("×");

  // Both the dialog text and its background come from tldraw's theme.
  const colors = await page.getByTestId(DIALOG).evaluate((el) => {
    const body = el.closest(".tlui-dialog__body") as HTMLElement;
    const content = el.closest(".tlui-dialog__content") as HTMLElement;
    return { text: getComputedStyle(body).color, background: getComputedStyle(content).backgroundColor };
  });
  const textRgb = parseCssColor(colors.text);
  const bgRgb = parseCssColor(colors.background);
  expect(textRgb).toBeTruthy();
  expect(bgRgb).toBeTruthy();
  expect(colorDistance({ r: textRgb!.r, g: textRgb!.g, b: textRgb!.b }, { r: bgRgb!.r, g: bgRgb!.g, b: bgRgb!.b })).toBeGreaterThan(40);
  await shot(page, "mermaid-convert-dark-dialog.png");
  await confirmDialog(page);
  const group = await waitForConvertedGroup(page, info);
  expect(group.type).toBe("group");

  const leafColors = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes()
      .filter((s: any) => typeof s.meta?.solidrawStableId === "string" && s.meta.solidrawStableId.startsWith(`${stableId}.`) && s.type === "text")
      .map((s: any) => s.props.color as string);
  }, info.stableId);
  expect(leafColors.length).toBeGreaterThan(0);
  for (const color of leafColors) expect(expectedNames.has(color), `${color} in ${[...expectedNames]}`).toBe(true);

  // The rendered fill of the converted nodes is the dark theme's grey.semi,
  // matching the dark Pele surface recorded from the displayed picture.
  const surface = recorded.find((r) => r.tag === "rect" && r.fill !== "none" && r.bbox[2] > 50);
  expect(surface).toBeTruthy();
  const nodeId = await page.evaluate((stableId) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((x: any) =>
      typeof x.meta?.solidrawStableId === "string" && x.meta.solidrawStableId.startsWith(`${stableId}.`) &&
      x.type === "geo" && x.props.w > 50 && x.props.h > 20);
    return s?.id ?? null;
  }, info.stableId);
  expect(nodeId).toBeTruthy();
  const renderedFill = await page.evaluate((id) => {
    const el = document.querySelector(`[data-shape-id="${id}"] .tl-geometry-fill`) as HTMLElement | null;
    const rect = el ?? document.querySelector(`[data-shape-id="${id}"] path`) as HTMLElement | null;
    return rect ? getComputedStyle(rect).fill : null;
  }, nodeId);
  const sourceSurface = rgb(surface!.fill);
  const rendered = renderedFill ? rgb(renderedFill) : null;
  expect(rendered, String(renderedFill)).toBeTruthy();
  expect(colorDistance(sourceSurface!, rendered!)).toBeLessThan(12);
  await shot(page, "mermaid-convert-dark-after.png");
});
