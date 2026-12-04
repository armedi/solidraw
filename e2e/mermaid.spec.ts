import { expect, test, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import path from "node:path";
import { registerExampleIsolation } from "./example-isolation.ts";
import { center, dragOnCanvas, expectEditorSyncIdle, expectNoUnmanagedShapes, expectParses,
  openEditor, read, reloadEditor, save, shapes } from "./helpers.ts";

registerExampleIsolation();
const FILE = path.resolve("examples/basic/pages/diagrams.tsx");
const RENDERER = `/@fs${path.resolve("packages/vite-plugin-solidraw/dist/renderer.js")}`;
const key = (i: number) => `pages/diagrams.tsx#${i}`;
const scene = (jsx: string) => `/** @solidraw-page-id solidraw-e2e000000000004 */
export const name = "Diagrams";
export default function DiagramsPage() { return (<>${jsx}</>); }\n`;
const names = ["flowchart", "sequence", "class", "state", "er", "journey", "gantt", "pie", "quadrant",
  "requirement", "git", "c4", "mindmap", "timeline", "sankey", "xychart", "block", "packet", "kanban",
  "architecture", "radar", "treemap", "ishikawa", "swimlane", "venn", "wardley", "treeview", "eventmodeling",
  "cynefin", "railroad", "delete-me"];

async function diagrams(page: Page) {
  return page.evaluate(async (url) => {
    const { getDisplayedMermaidDiagram } = await import(/* @vite-ignore */ url);
    const ed = (window as any).__solidrawEditor;
    return ed.getCurrentPageShapes().map((s: any) => {
      const state = getDisplayedMermaidDiagram(s.id);
      const host = document.querySelector(`[data-mermaid-shape-id="${s.id}"]`);
      const normalized = document.createElement("div");
      if (state.ok) normalized.innerHTML = state.result.svg;
      return { id: s.id, key: s.meta?.solidrawKey, type: s.type, x: s.x, y: s.y, props: s.props,
        bounds: ed.getShapeGeometry(s).bounds.toJson(), state,
        svg: host?.querySelector("svg")?.outerHTML ?? "", displayedMatches: !!state.ok && normalized.innerHTML === host?.lastElementChild?.innerHTML };
    });
  }, RENDERER);
}

async function ready(page: Page, count = names.length) {
  await expect.poll(async () => {
    const all = await diagrams(page);
    return all.length === count && all.every((d: any) => d.type === "solidraw-mermaid" && d.state.ok && d.svg)
      ? true
      : all.map((d: any) => ({ key: d.key, type: d.type, state: d.state.ok ? "ready" : d.state.message, svgLength: d.svg.length }));
  }, { timeout: 45_000 }).toBe(true);
}

async function zoomTo(page: Page, index: number) {
  await page.evaluate((k) => {
    const ed = (window as any).__solidrawEditor;
    const s = ed.getCurrentPageShapes().find((s: any) => s.meta?.solidrawKey === k);
    ed.zoomToBounds(ed.getShapePageBounds(s.id), { animation: { duration: 0 }, inset: 90 });
  }, key(index));
}

test("all 31 example diagrams are one Pele object at natural size, stable across zoom/resize", async ({ page }) => {
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page);
  const all = await diagrams(page);
  expect(all).toHaveLength(names.length);
  for (const [i, diagram] of all.entries()) {
    expect(diagram.key).toBe(key(i));
    expect(diagram.state.ok, JSON.stringify(diagram.state)).toBe(true);
    expect(diagram.svg).toContain('class="pele ');
    expect(diagram.displayedMatches, names[i]).toBe(true);
    expect(diagram.props.w).toBe(diagram.state.result.width);
    expect(diagram.props.h).toBe(diagram.state.result.height);
    expect(diagram.bounds.w).toBe(diagram.state.result.width);
    expect(diagram.bounds.h).toBe(diagram.state.result.height);
  }
  const sizes = all.map((d: any) => [d.id, d.props.w, d.props.h]);
  for (const z of [0.1, 0.5, 1, 2]) {
    await page.evaluate((z) => (window as any).__solidrawEditor.setCamera({ x: 0, y: 0, z }), z);
    expect((await diagrams(page)).map((d: any) => [d.id, d.props.w, d.props.h])).toEqual(sizes);
  }
  await page.setViewportSize({ width: 850, height: 650 });
  expect((await diagrams(page)).map((d: any) => [d.id, d.props.w, d.props.h])).toEqual(sizes);
  await page.setViewportSize({ width: 1400, height: 900 });
  await zoomTo(page, 0);
  await expect(page.locator(`[data-mermaid-shape-id="${all[0].id}"] svg`).first()).toBeVisible();
});

test("source edits update the displayed SVG in place; syntax and empty errors recover at the previous size", async ({ page }) => {
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page);
  await expectEditorSyncIdle(page);
  const before = (await diagrams(page))[0];
  const original = read(FILE);
  save(FILE, original.replace("A[Start]", "A[Begin]"));
  await expect.poll(async () => (await diagrams(page))[0].svg, { timeout: 15_000 }).toContain("Begin");
  expect((await diagrams(page))[0].id).toBe(before.id);
  await zoomTo(page, 0);
  const updated = (await diagrams(page))[0];
  const bad = 'flowchart LR\n A[<img src=x onerror=alert(1)>] --> B[';
  save(FILE, read(FILE).replace(/flowchart LR[\s\S]*?end`/, `${bad}\u0060`));
  const host = page.locator(`[data-mermaid-shape-id="${before.id}"]`);
  await expect(host.locator('[role="alert"]')).toContainText(/syntax|expecting|invalid/i);
  expect(await host.locator("img, script").count()).toBe(0);
  const failed = (await diagrams(page))[0];
  expect(failed.state.ok).toBe(false);
  expect([failed.props.w, failed.props.h]).toEqual([updated.props.w, updated.props.h]);
  expect(failed.id).toBe(before.id);
  expect((await diagrams(page))[1].state.ok).toBe(true);
  save(FILE, original.replace(/flowchart LR[\s\S]*?end`/, "`"));
  await expect(host.locator('[role="alert"]')).toHaveText("Mermaid source is empty.");
  save(FILE, original);
  await expect.poll(async () => (await diagrams(page))[0].svg, { timeout: 15_000 }).toContain("Start");
  expect((await diagrams(page))[0].id).toBe(before.id);
  expect((await diagrams(page))[0].state.result.svg).toBe(before.state.result.svg);
});

test("SVG links cannot hijack selection/drag; move/rotation/opacity and delete write only the tag", async ({ page }) => {
  save(FILE, read(FILE).replace("A[Start] --> B{Decide}", 'A[Start] --> B{Decide}\n  click A href "https://example.com" "Open" _blank'));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page);
  await zoomTo(page, 0);
  const first = (await diagrams(page))[0];
  const original = read(FILE);
  const host = page.locator(`[data-mermaid-shape-id="${first.id}"]`);
  expect(await host.locator("a, [tabindex], [contenteditable=true]").count()).toBe(0);
  // Pele emits no focusable nodes, and the whole picture is inert: keyboard and
  // pointer events belong to tldraw's shape layer, never to SVG content.
  expect(await host.evaluate((el) => (el as HTMLElement).inert)).toBe(true);
  expect(await host.evaluate((el) => el.hasAttribute("inert"))).toBe(true);
  expect(await host.locator(".solidraw-mermaid-picture *").evaluateAll((els) =>
    els.every((el) => getComputedStyle(el).pointerEvents === "none"))).toBe(true);
  const label = await host.locator('[data-id="A"] text').first().boundingBox();
  expect(label).toBeTruthy();
  const at = { x: label!.x + label!.width / 2, y: label!.y + label!.height / 2 };
  await page.mouse.click(at.x, at.y);
  await expect.poll(() =>
    page.evaluate(() => (window as any).__solidrawEditor.getSelectedShapeIds())
  ).toEqual([first.id]);
  // tldraw 5 handles a double click on pointer down; dragging within the
  // double-click window after the click above would be that double click.
  await page.waitForTimeout(520);
  await dragOnCanvas(page, at, { x: at.x + 80, y: at.y + 40 });
  await expect.poll(() => read(FILE), { timeout: 20_000 }).not.toBe(original);
  await expectEditorSyncIdle(page);
  const moved = (await diagrams(page))[0];
  expect(moved.x).toBeGreaterThan(first.x);
  expect(moved.y).toBeGreaterThan(first.y);
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.updateShape({ id, type: "solidraw-mermaid", rotation: Math.PI / 6, opacity: 0.5 });
  }, first.id);
  await expect.poll(() => read(FILE)).toMatch(/rotation=\{29\.999|rotation=\{30\}/);
  await expect.poll(() => read(FILE)).toContain("opacity={0.5}");
  const stripTransform = (src: string) => src.replace(/^(\s*)<mermaid\b[^>]*>/m, "$1<mermaid>");
  expect(stripTransform(expectParses(FILE))).toBe(stripTransform(original));
  expect(page.context().pages()).toHaveLength(1);

  await zoomTo(page, 30);
  const target = await center(page, key(30));
  await page.mouse.click(target.x, target.y);
  await page.keyboard.press("Delete");
  await expect.poll(() => read(FILE)).not.toContain("DELETE_ME_NODE");
  await expect.poll(async () => (await shapes(page))[key(30)]).toBeUndefined();
  expectParses(FILE);
  expect(read(FILE)).toContain("flowchart LR");
});

test("duplicate and paste persist new Mermaid tags with distinct SVG ids and no unmanaged ghosts", async ({ page }) => {
  save(FILE, scene(`<mermaid x={40} y={40} code={\`flowchart LR\n A[Same] --> B[Source]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  await expectEditorSyncIdle(page);
  const first = (await diagrams(page))[0];
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.select(id);
    ed.duplicateShapes([id], { x: 0, y: 180 });
  }, first.id);
  await expect.poll(() => (read(FILE).match(/<mermaid\b/g) ?? []).length).toBe(2);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await expectNoUnmanagedShapes(page);
  await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    ed.putContentOntoCurrentPage(ed.getContentFromCurrentPage([id]), { point: { x: 600, y: 300 } });
    ed.zoomToFit({ animation: { duration: 0 } });
  }, first.id);
  await expect.poll(() => (read(FILE).match(/<mermaid\b/g) ?? []).length).toBe(3);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await expectNoUnmanagedShapes(page);
  await ready(page, 3);
  const all = await diagrams(page);
  expect(new Set(all.map((d: any) => d.key)).size).toBe(3);
  expect(new Set(all.map((d: any) => d.state.source)).size).toBe(1);
  const svgIds = await page.locator(".solidraw-mermaid-picture svg [id]").evaluateAll((els) => els.map((el) => el.id));
  expect(new Set(svgIds).size).toBe(svgIds.length);
  await reloadEditor(page, { pageName: "Diagrams" });
  await ready(page, 3);
});

/** Copy one shape through tldraw's menu/native copy and return the tldraw HTML payload. */
async function copySelectedDiagram(page: Page, id: string): Promise<string> {
  await page.evaluate((shapeId) => {
    const ed = (window as any).__solidrawEditor;
    ed.setCurrentTool("select");
    ed.select(shapeId);
    ed.focus();
  }, id);
  await page.getByRole("application", { name: "tldraw" }).press("ControlOrMeta+c");
  let html = "";
  await expect.poll(async () => {
    html = await page.evaluate(async () => {
      for (const item of await navigator.clipboard.read()) {
        if (!item.types.includes("text/html")) continue;
        const text = await (await item.getType("text/html")).text();
        if (text.includes("data-tldraw")) return text;
      }
      return "";
    });
    return html.includes("data-tldraw");
  }, { timeout: 15_000 }).toBe(true);
  return html;
}

/** Node-side decode of tldraw's v3 clipboard payload: assets are plain, the rest is lz-compressed. */
function decodeClipboard(html: string) {
  const json = JSON.parse(html.match(/<div data-tldraw[^>]*>([\s\S]*)<\/div>/)?.[1] ?? "");
  const tldrawPath = createRequire(path.resolve("packages/vite-plugin-solidraw/package.json")).resolve("tldraw");
  const lz = createRequire(tldrawPath)("lz-string") as { decompressFromBase64(value: string): string };
  return { ...JSON.parse(lz.decompressFromBase64(json.data.otherCompressed)), assets: json.data.assets };
}

test("a copied Mermaid diagram pastes into a stock tldraw editor as an SVG image", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  save(FILE, scene(`<mermaid x={40} y={40} rotation={30} code={\`flowchart LR\n A[Clipboard] --> B[Picture]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  await expectEditorSyncIdle(page);
  const before = read(FILE);
  const diagram = (await diagrams(page))[0];
  const html = await copySelectedDiagram(page, diagram.id);

  expect(read(FILE)).toBe(before);
  const canvas = await page.evaluate((id) => {
    const ed = (window as any).__solidrawEditor;
    return {
      types: ed.getCurrentPageShapes().map((s: any) => s.type),
      svgAssets: ed.getAssets().filter((a: any) => a.props.mimeType === "image/svg+xml").length,
      rotation: ed.getShape(id).rotation,
    };
  }, diagram.id);
  expect(canvas.types).toEqual(["solidraw-mermaid"]);
  expect(canvas.svgAssets).toBe(0);
  expect(canvas.rotation).toBeCloseTo(Math.PI / 6);

  const content = decodeClipboard(html);
  const pasted = await page.evaluate(async ({ renderer, content }) => {
    const code = await (await fetch(renderer)).text();
    const url = code.match(/from\s+"([^"]*\/tldraw\.js[^"]*)"/)?.[1];
    if (!url) throw new Error("tldraw module specifier not found in transformed renderer");
    const t: any = await import(/* @vite-ignore */ url);
    const container = document.createElement("div");
    document.body.append(container);
    const store = t.createTLStore({ shapeUtils: t.defaultShapeUtils, bindingUtils: t.defaultBindingUtils });
    const stock = new t.Editor({ store, shapeUtils: t.defaultShapeUtils, bindingUtils: t.defaultBindingUtils,
      tools: [], getContainer: () => container });
    // A stock tldraw app persists a pasted data URL through its 'file' asset handler.
    stock.registerExternalAssetHandler("file", async ({ file, assetId }: any) => {
      const previous = assetId ? stock.getAsset(assetId) : undefined;
      return t.AssetRecordType.create({
        id: assetId ?? t.AssetRecordType.createId(t.getHashForString(file.name)),
        type: "image",
        props: { name: file.name, src: await t.FileHelpers.blobToDataUrl(file), w: previous?.props.w ?? 1,
          h: previous?.props.h ?? 1, mimeType: file.type, isAnimated: false },
        meta: {},
      });
    });
    let error = null;
    try { stock.putContentOntoCurrentPage(content, { select: true }); } catch (e) { error = String(e); }
    const deadline = Date.now() + 5000;
    while (!stock.getAssets()[0]?.props?.src && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const result = { error, shapes: stock.getCurrentPageShapes(), assets: stock.getAssets() };
    stock.dispose();
    container.remove();
    return result;
  }, { renderer: RENDERER, content });

  expect(pasted.error).toBeNull();
  expect(pasted.shapes).toHaveLength(1);
  const shape = pasted.shapes[0] as any;
  expect(shape.type).toBe("image");
  expect(shape.meta).toEqual({ solidrawMermaid: { source: diagram.props.source, css: diagram.props.css } });
  expect(shape.props.w).toBe(diagram.props.w);
  expect(shape.props.h).toBe(diagram.props.h);
  // `<mermaid rotation>` is authored in degrees; the shape record holds radians.
  expect(shape.rotation).toBeCloseTo(canvas.rotation);
  expect(pasted.assets).toHaveLength(1);
  const asset = pasted.assets[0] as any;
  expect(asset.id).toBe(shape.props.assetId);
  expect(asset.props.mimeType).toBe("image/svg+xml");
  expect(asset.props.src.startsWith("data:image/svg+xml")).toBe(true);
  const svg = Buffer.from(asset.props.src.split(",")[1]!, "base64").toString("utf8");
  expect(svg).toContain("Clipboard");
  expect(svg).toContain("Picture");
  expect((svg.match(/@font-face/g) ?? []).length).toBe(4);
  expect(svg).not.toContain("var(--");
  expect(svg).toContain(`viewBox="0 0 ${diagram.props.w} ${diagram.props.h}"`);
  const rootTag = svg.slice(0, svg.indexOf(">") + 1);
  expect(rootTag).toContain(`width="${diagram.props.w}"`);
  expect(rootTag).toContain(`height="${diagram.props.h}"`);
});

test("pasting a copied Mermaid diagram inside solidraw writes a new live Mermaid tag", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  save(FILE, scene(`<mermaid x={40} y={40} code={\`flowchart LR\n A[Again] --> B[Live]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  await expectEditorSyncIdle(page);
  const diagram = (await diagrams(page))[0];
  await copySelectedDiagram(page, diagram.id);
  await page.getByRole("application", { name: "tldraw" }).press("ControlOrMeta+v");
  await expect.poll(() => (read(FILE).match(/<mermaid\b/g) ?? []).length).toBe(2);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await expectNoUnmanagedShapes(page);
  await ready(page, 2);
  const all = await diagrams(page);
  expect(new Set(all.map((d: any) => d.state.source)).size).toBe(1);
  const canvas = await page.evaluate(() => {
    const ed = (window as any).__solidrawEditor;
    return {
      images: ed.getCurrentPageShapes().filter((s: any) => s.type === "image").length,
      svgAssets: ed.getAssets().filter((a: any) => a.props.mimeType === "image/svg+xml").length,
    };
  });
  expect(canvas.images).toBe(0);
  expect(canvas.svgAssets).toBe(0);
});

test("theme changes keep layout; SVG and PNG exports include resolved diagrams and all sans faces", async ({ page }) => {
  save(FILE, scene(`<mermaid code={\`flowchart LR\n accTitle: Export diagram\n A["<b>Bold</b> and <i>italic</i>"] --> B[Exported]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  const initial = (await diagrams(page))[0];
  const styledText = await page.locator(".solidraw-mermaid-picture tspan").evaluateAll((els) => els.map((el) => ({
    text: el.textContent, weight: getComputedStyle(el).fontWeight, style: getComputedStyle(el).fontStyle,
  })));
  expect(styledText).toContainEqual({ text: "Bold", weight: "700", style: "normal" });
  expect(styledText).toContainEqual({ text: "italic", weight: "400", style: "italic" });
  const colour = () => page.locator(".solidraw-mermaid-picture text").first().evaluate((el) => getComputedStyle(el).fill);
  const light = await colour();
  await page.evaluate(() => (window as any).__solidrawEditor.user.updateUserPreferences({ colorScheme: "dark" }));
  await expect.poll(colour).not.toBe(light);
  expect((await diagrams(page))[0].state.result.svg).toBe(initial.state.result.svg);
  const exported = await page.evaluate(async (id) => {
    const ed = (window as any).__solidrawEditor;
    const light = await ed.getSvgString([id], { darkMode: false });
    const dark = await ed.getSvgString([id], { darkMode: true });
    const png = await ed.toImage([id], { format: "png", background: true });
    const bytes = new Uint8Array(await png.blob.arrayBuffer());
    return { light: light.svg, dark: dark.svg, png: Array.from(bytes) };
  }, initial.id);
  const lightSvg = exported.light as string;
  expect(lightSvg).toContain("Exported");
  expect(lightSvg).toContain("pele-flowchart");
  expect(lightSvg).not.toContain("var(--");
  expect(lightSvg).not.toContain('foreignObject');
  expect(exported.dark).not.toBe(lightSvg);
  expect(lightSvg).toContain('font-family="tldraw_sans, sans-serif"');
  expect((lightSvg.match(/@font-face/g) ?? []).length).toBe(4);
  expect(lightSvg).toMatch(/font-style: italic/);
  expect(lightSvg).toMatch(/font-weight: bold/);
  const exportedIds = [...lightSvg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const displayedIds = [...initial.state.result.svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  expect(exportedIds.some((id) => displayedIds.includes(id))).toBe(false);
  expect(exported.png.slice(0, 8)).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
});

test("scopeMermaidCss output is exactly one @scope rule for adversarial CSS", async ({ page }) => {
  await page.goto("/");
  const adversarial: Array<[string, string]> = [
    ["shape:1", ".a { fill: red }"],
    ["shape:1", "} .leak { fill: red } }"],
    ['shape:1', '.a { content: "}" }'],
    ["shape:1", ".a { /* } */ fill: red }"],
    ["shape:1", '.a { content: "\\"}b" }'],
    ["shape:1", ".a { background: url(}) } body { fill: red }"],
    ["shape:1", '.a { background: url(") } }") }'],
    ["shape:1", ".a { fill: red"],
    ["shape:1", ".a { content: \"\n} } body { fill: red }"],
    ["shape:1", ".a { background: URL(}) } body { fill: red }"],
    ["shape:1", ".a { background: \\75 rl(}) } body { fill: red }"],
    ["shape:1", ".a { content: 'abc"],
    ["shape:1", ".a { /* abc"],
    ["shape:1", "#url(/*) } } body { fill: red } */"],
    ["shape:1", "u}rl({) } body { fill: red }"],
    ["shape:1", ".a { background: \\75\r\nrl(}) } body { fill: red }"],
    ["shape:1", "@keyframes leak { from { fill: red } } .ok { fill: blue }"],
    ["shape:1", "@property --leak { syntax: \"<color>\"; inherits: true; initial-value: red; } .ok { fill: blue }"],
    ["shape:1", ".a { fill: red\\"],
    ["a\"b\\c", ".a{}"],
  ];
  const results = await page.evaluate(async ({ url, inputs }) => {
    const { scopeMermaidCss } = await import(/* @vite-ignore */ url);
    return inputs.map(([id, css]) => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(scopeMermaidCss(id, css));
      return [...sheet.cssRules].map((rule) => ({
        type: rule.constructor.name,
        inner: "cssRules" in rule ? [...(rule as CSSScopeRule).cssRules].map((r) => r.cssText) : [],
      }));
    });
  }, { url: RENDERER, inputs: adversarial });
  for (const rules of results) {
    expect(rules).toHaveLength(1);
    expect(rules[0]!.type).toBe("CSSScopeRule");
  }
  const globalAtRuleCases = results.filter((rules) =>
    rules[0]!.inner.some((text) => text.includes(".ok")));
  expect(globalAtRuleCases).toHaveLength(2);
  for (const rules of globalAtRuleCases) {
    const inner = rules[0]!.inner.join(" ");
    expect(inner).toContain(".ok");
    expect(inner).not.toContain("keyframes");
    expect(inner).not.toContain("property");
  }
});

test("SVG export evaluates author CSS against original ids and honours :scope hiding", async ({ page }) => {
  await page.goto("/");
  const url = `/@fs${path.resolve("packages/vite-plugin-solidraw/src/client/mermaid-export.ts")}`;
  const result = await page.evaluate(async (moduleUrl) => {
    const { mermaidSvgForExport } = await import(/* @vite-ignore */ moduleUrl);
    const input = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><defs><linearGradient id="paint"><stop offset="0" stop-color="#000000"/></linearGradient></defs><rect id="target" width="20" height="10" fill="url(#paint)"/></svg>`;
    const theme = { isDarkMode: false, cssVariables: { "--pele-font": "sans-serif" } };
    const options = { shapeId: "shape:test", width: 20, height: 10 };
    return {
      styled: mermaidSvgForExport(input, theme, {
        ...options, css: '#paint stop { stop-color: rgb(4, 5, 6); } #target { stroke: rgb(1, 2, 3); }',
      }),
      hidden: mermaidSvgForExport(input, theme, { ...options, css: ":scope { display: none; }" }),
      faded: mermaidSvgForExport(input, theme, { ...options, css: ":scope { opacity: 0.5; }" }),
    };
  }, url);
  expect(result.styled).toContain("rgb(4, 5, 6)");
  expect(result.styled).toContain("rgb(1, 2, 3)");
  expect(result.styled).not.toContain('id="target"');
  expect(result.styled).not.toContain('id="paint"');
  expect(result.styled).toContain("url(#solidraw-export-");
  expect(result.hidden).toBe("");
  expect(result.faded).toContain('opacity="0.5"');
});

test("custom css :scope hiding leaves conversion with nothing to convert", async ({ page }) => {
  save(FILE, scene(`<mermaid x={40} y={40} css={":scope { display: none; }"} code={\`flowchart LR
 A[Visible] --> B[Hidden]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  const diagram = (await diagrams(page))[0];
  const converted = await page.evaluate((id) => (window as any).__solidrawConvertDiagram(id), diagram.id);
  expect(converted).toMatchObject({ ok: false, reason: "empty" });
});

test("custom css display:none is baked into SVG export and omitted by conversion", async ({ page }) => {
  save(FILE, scene(`<mermaid x={40} y={40} css={\`.pele-node[data-id="B"] { display: none; }\`} code={\`flowchart LR
 A[Visible] --> B[Hidden]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  const diagram = (await diagrams(page))[0];
  const svg = await page.evaluate(async (id) =>
    (await (window as any).__solidrawEditor.getSvgString([id], { darkMode: false })).svg, diagram.id);
  expect(svg).toContain("Visible");
  expect(svg).toContain('display="none"');
  const converted = await page.evaluate((id) => (window as any).__solidrawConvertDiagram(id), diagram.id);
  expect(converted.ok, JSON.stringify(converted)).toBe(true);
  const flatten = (nodes: any[]): any[] =>
    nodes.flatMap((node) => [node, ...(Array.isArray(node.children) ? flatten(node.children) : [])]);
  expect(flatten(converted.children).some((node) => node.text === "Visible")).toBe(true);
  expect(flatten(converted.children).some((node) => node.text === "Hidden")).toBe(false);
});

const CUSTOM_CSS = `:scope { --pele-accent: #e03131; }
.pele { --pele-line: #1971c2; }
.pele-node[data-id="A"] rect { fill: var(--pele-accent); }
.pele-edge path { stroke: var(--pele-line); }`;

test("custom css is scoped to one diagram live, in SVG export, and through conversion", async ({ page }) => {
  save(FILE, scene(`<mermaid x={40} y={40} css={\`${CUSTOM_CSS}\`} code={\`flowchart LR
 A[Styled] --> B[Sibling]\`} />
    <mermaid x={360} y={40} code={\`flowchart LR
 A[Styled] --> B[Sibling]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 2);
  const all = await diagrams(page);
  const styled = all.find((d: any) => d.props.css === CUSTOM_CSS);
  const plain = all.find((d: any) => d.props.css === "");
  expect(styled).toBeTruthy();
  expect(plain).toBeTruthy();

  const live = await page.evaluate(({ styledId, plainId }) => {
    const styles = (id: string) => {
      const host = document.querySelector(`[data-mermaid-shape-id="${id}"]`);
      const rect = host?.querySelector('.pele-node[data-id="A"] rect');
      const edge = host?.querySelector(".pele-edge path");
      return {
        fill: rect ? getComputedStyle(rect).fill : null,
        stroke: edge ? getComputedStyle(edge).stroke : null,
        accent: host ? getComputedStyle(host).getPropertyValue("--pele-accent").trim() : null,
      };
    };
    return { styled: styles(styledId), plain: styles(plainId) };
  }, { styledId: styled.id, plainId: plain.id });
  expect(live.styled).toEqual({ fill: "rgb(224, 49, 49)", stroke: "rgb(25, 113, 194)", accent: "#e03131" });
  expect(live.plain.fill).not.toBe(live.styled.fill);
  expect(live.plain.stroke).not.toBe(live.styled.stroke);

  const exported = await page.evaluate(async ({ styledId, plainId }) => {
    const ed = (window as any).__solidrawEditor;
    return {
      styled: (await ed.getSvgString([styledId], { darkMode: false })).svg,
      plain: (await ed.getSvgString([plainId], { darkMode: false })).svg,
    };
  }, { styledId: styled.id, plainId: plain.id });
  expect(exported.styled).toContain("rgb(224, 49, 49)");
  expect(exported.styled).toContain("rgb(25, 113, 194)");
  expect(exported.plain).not.toContain("rgb(224, 49, 49)");
  expect(exported.plain).not.toContain("rgb(25, 113, 194)");
  expect(exported.styled).not.toContain("@scope");

  const flatten = (nodes: any[]): any[] =>
    nodes.flatMap((node) => [node, ...(Array.isArray(node.children) ? flatten(node.children) : [])]);
  const converted = await page.evaluate((ids) => {
    const convert = (window as any).__solidrawConvertDiagram;
    return { styled: convert(ids.styled), plain: convert(ids.plain) };
  }, { styled: styled.id, plain: plain.id });
  expect(converted.styled.ok, JSON.stringify(converted.styled)).toBe(true);
  expect(converted.plain.ok, JSON.stringify(converted.plain)).toBe(true);
  expect(flatten(converted.styled.children).some((node) => node.props?.color === "red")).toBe(true);
  expect(flatten(converted.plain.children).some((node) => node.props?.color === "red")).toBe(false);
});

test("clipboard copy and paste carry custom css and keep the exported image styled", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  save(FILE, scene(`<mermaid x={40} y={40} css={\`${CUSTOM_CSS}\`} code={\`flowchart LR
 A[Clipboard] --> B[Picture]\`} />`));
  await openEditor(page, { pageName: "Diagrams" });
  await ready(page, 1);
  await expectEditorSyncIdle(page);
  const diagram = (await diagrams(page))[0];
  // Earlier tests leave their own diagram on the shared clipboard; clear it so
  // the poll in copySelectedDiagram cannot return that stale payload.
  await page.evaluate(() => navigator.clipboard.writeText(""));
  const html = await copySelectedDiagram(page, diagram.id);
  const content = decodeClipboard(html);
  const image = content.shapes[0] as any;
  expect(image.meta).toEqual({ solidrawMermaid: { source: diagram.props.source, css: CUSTOM_CSS } });
  const asset = content.assets.find((a: any) => a.id === image.props.assetId);
  const svg = Buffer.from(asset.props.src.split(",")[1]!, "base64").toString("utf8");
  expect(svg).toContain("rgb(224, 49, 49)");
  expect(svg).not.toContain("var(--");
  expect(svg).not.toContain("@scope");

  await page.getByRole("application", { name: "tldraw" }).press("ControlOrMeta+v");
  await expect.poll(() => (read(FILE).match(/<mermaid\b/g) ?? []).length).toBe(2);
  await expectEditorSyncIdle(page);
  expectParses(FILE);
  await ready(page, 2);
  const pasted = await diagrams(page);
  expect(pasted.every((d: any) => d.props.css === CUSTOM_CSS)).toBe(true);
  const fills = await page.locator('.pele-node[data-id="A"] rect').evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).fill));
  expect(fills).toEqual(["rgb(224, 49, 49)", "rgb(224, 49, 49)"]);
});

test("late sans fonts are loaded before measurement and invalidate the diagram geometry", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/fonts/IBMPlexSans*", async (route) => { await gate; await route.continue(); });
  save(FILE, scene(`<mermaid code={\`flowchart LR\n A[This label uses the loaded sans metrics] --> B[Ready]\`} />`));
  try {
    await openEditor(page, { pageName: "Diagrams" });
    await expect(page.getByText("Loading diagram font…", { exact: true })).toBeVisible();
    const before = (await diagrams(page))[0];
    expect([before.props.w, before.props.h]).toEqual([320, 180]);
    release();
    await ready(page, 1);
    const after = (await diagrams(page))[0];
    expect(after.id).toBe(before.id);
    expect([after.bounds.w, after.bounds.h]).toEqual([after.state.result.width, after.state.result.height]);
    expect([after.props.w, after.props.h]).not.toEqual([before.props.w, before.props.h]);
    const font = await page.locator(".solidraw-mermaid-picture text").first().evaluate((el) => ({
      family: getComputedStyle(el).fontFamily,
      loaded: [...document.fonts].filter((f) => f.family === "tldraw_sans" && f.status === "loaded").length,
    }));
    expect(font.family).toBe("tldraw_sans, sans-serif");
    expect(font.loaded).toBe(4);
  } finally { release(); }
});
