import { randomUUID } from "node:crypto";
import { promises as fs, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, type ApiContext } from "../src/server/api.ts";
import { computeStructuralIds, jsxTagName } from "../src/server/ids.ts";
import { parseModule } from "../src/server/source-tag.ts";
import { commitSource } from "../src/server/file-store.ts";
import type { ConvertedNode } from "../src/server/convert-mermaid.ts";
import { mermaidSourceOf } from "../src/mermaid/source.ts";

let root: string, full: string, ctx: ApiContext;
const file = "pages/diagram.tsx";
const diagram = "flowchart LR\n  A-->B";
const tag = `<mermaid x={40} y={40}>{\`\n${diagram}\n\`}</mermaid>`;
const page = (jsx = tag) => `// outside bytes stay intact\nexport default function Page() {\n  return (\n    <>\n      ${jsx}\n    </>\n  );\n}\n`;
const nodes: ConvertedNode[] = [
  { tag: "rect", props: { x: 1.234, y: -2, w: 30, h: 20, color: "black" } },
  { tag: "group", props: { x: 40, opacity: 0.5 }, children: [
    { tag: "line", props: { points: [{ x: 0, y: 0 }, { x: 10.126, y: 20 }] } },
    { tag: "text", props: {}, text: 'Native "label"\n<&gt;>' },
  ] },
];
const read = () => readFileSync(full, "utf8");
function setup(source = page()) { writeFileSync(full, source); return source; }
function locator(source = read(), tagName = "mermaid") {
  const entry = computeStructuralIds(parseModule(source) as never).find(({ node }) => jsxTagName(node) === tagName)!;
  const start = (entry.node as any).loc.start;
  return { file, line: start.line, column: start.column, stableId: entry.id };
}
function request(extra: Record<string, unknown> = {}) { return { ...locator(), txId: randomUUID(), expectedSource: diagram, children: structuredClone(nodes), ...extra }; }
function success<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}
beforeEach(() => {
  root = mkdtempSync("/tmp/solidraw-conversion-");
  mkdirSync(path.join(root, "pages")); full = path.join(root, file);
  ctx = { root, log: () => {}, onWrite: vi.fn() };
  setup();
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("Mermaid eligibility", () => {
  test.each([
    ["template", tag, diagram],
    ["JSX text", `<mermaid>flowchart LR\n        A--&gt;B\n      </mermaid>`, "flowchart LR A-->B"],
    ["pieces", `<mermaid>{"flowchart LR"}\n        {\`\n  A-->B\`}\n      </mermaid>`, diagram],
    ["inline space", `<mermaid>{"flowchart"} {"LR"}{\`\n  A-->B\`}</mermaid>`, diagram],
    ["quoted code", `<mermaid code="flowchart LR; A--&gt;B" />`, "flowchart LR; A-->B"],
    ["expression code", `<mermaid code={\`\n${diagram}\n\`} />`, diagram],
    ["source", `<mermaid source={"flowchart LR; A-->B"} />`, "flowchart LR; A-->B"],
    ["code precedence", `<mermaid code="flowchart LR; A-->B" source={computed}>ignored</mermaid>`, "flowchart LR; A-->B"],
    ["empty code uses children not source", `<mermaid code=" " source="ignored">{\`${diagram}\`}</mermaid>`, diagram],
    ["nullish code uses source", `<mermaid code={null} source={\`${diagram}\`} />`, diagram],
    ["nonstring code uses children not source", `<mermaid code={false} source={computed}>{\`${diagram}\`}</mermaid>`, diagram],
    ["frame", `<frame>${tag}</frame>`, diagram],
    ["parenthesized child", `<frame>{(${tag})}</frame>`, diagram],
  ])("decodes %s", async (_name, jsx, expected) => {
    setup(page(jsx));
    expect(await api.checkMermaidConvertible(ctx, locator())).toEqual({ ok: true, source: expected });
    expect(ctx.onWrite).not.toHaveBeenCalled();
  });

  test.each([
    ["dynamic-source", `<mermaid code="graph TD; A-->B">{source}</mermaid>`],
    ["dynamic-source", `<mermaid code="graph TD; A-->B"><text>not source</text></mermaid>`],
    ["dynamic-source", `<mermaid>{source}</mermaid>`],
    ["dynamic-source", `<mermaid code={getSource()} />`],
    ["dynamic-source", `<mermaid>{\`graph TD; A[${"${label}"}]\`}</mermaid>`],
    ["dynamic-source", `<mermaid><text>not source</text></mermaid>`],
    ["dynamic-source", `<mermaid children={getSource()} />`],
    ["spread-props", `<mermaid {...props} code="graph TD; A-->B" />`],
    ["not-single-instance", `<For each={items}>{() => ${tag}}</For>`],
    ["not-single-instance", `<frame>{items.map(() => ${tag})}</frame>`],
    ["not-single-instance", `<Show when={ready}>${tag}</Show>`],
    ["not-single-instance", `<Card>${tag}</Card>`],
    ["not-single-instance", `<frame>{ready && ${tag}}</frame>`],
    ["not-single-instance", `<frame>{ready ? ${tag} : null}</frame>`],
  ])("blocks %s without touching disk (%s)", async (reason, jsx) => {
    const original = setup(page(jsx));
    const r = await api.checkMermaidConvertible(ctx, locator());
    expect(r).toMatchObject({ ok: false, reason, error: expect.any(String) });
    expect(await api.convertMermaidToShapes(ctx, request())).toMatchObject({ ok: false, reason });
    expect(read()).toBe(original);
  });

  test("blocks reusable definitions, non-page files, bad locators and non-Mermaid elements", async () => {
    setup(`function Reusable() { return ${tag}; }\nexport default () => <frame><Reusable /></frame>;`);
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "not-page-component" });
    mkdirSync(path.join(root, "components"));
    writeFileSync(path.join(root, "components/Diagram.tsx"), page());
    expect(await api.checkMermaidConvertible(ctx, { ...locator(page()), file: "components/Diagram.tsx" })).toMatchObject({ ok: false, reason: "not-page-component" });
    expect(await api.checkMermaidConvertible(ctx, { file, stableId: "absent" })).toMatchObject({ ok: false, reason: "not-found" });
    expect(await api.checkMermaidConvertible(ctx, locator(read(), "frame"))).toMatchObject({ ok: false, reason: "not-mermaid" });
    expect(await api.checkMermaidConvertible(ctx, { file: "../outside.tsx", stableId: "0" })).toMatchObject({ ok: false, reason: "not-found" });
  });

  test.each([
    `export default () => <>${tag}</>;`,
    `const Page = () => <>${tag}</>; export default Page;`,
    `function Page() { return <>${tag}</>; } export default Page;`,
    `function Reusable() { return <rect />; } const Page = () => <frame>${tag}</frame>; export default Page;`,
  ])("recognizes ordinary default exports (%s)", async (source) => {
    setup(source);
    expect(await api.checkMermaidConvertible(ctx, locator())).toEqual({ ok: true, source: diagram });
    success(await api.convertMermaidToShapes(ctx, request()));
  });

  test.each([
    `export default function Page({depth = 2}) { return <>${tag}{depth > 0 && <Page depth={depth - 1} />}</>; }`,
    `const Page = () => <>${tag}<Again /></>; const Again = Page; export default Page;`,
    `const Page = function Inner() { return <>${tag}<Page /></>; }; export default Page;`,
  ])("blocks local page reuse even without an importing module (%s)", async (source) => {
    const original = setup(source);
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "not-single-instance" });
    expect(await api.convertMermaidToShapes(ctx, request())).toMatchObject({ ok: false, reason: "not-single-instance" });
    expect(read()).toBe(original);
  });

  test.each([
    `import Page from "./pages/diagram"; export default Page;`,
    `import type Page from "./pages/diagram";`,
    `export { default as Page } from "./pages/diagram.tsx";`,
    `export * from "/pages/diagram.tsx";`,
    `export const load = () => import("./pages/diagram");`,
    `export const load = () => import(\`./pages/diagram.tsx\`);`,
    `import Broken from './pages/diagram'; const oops = ;`,
  ])("blocks imported pages (%s)", async (source) => {
    writeFileSync(path.join(root, "consumer.ts"), source);
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "imported-page" });
    expect(await api.convertMermaidToShapes(ctx, request())).toMatchObject({ ok: false, reason: "imported-page" });
  });

  test("uses configured page discovery and folder index resolution", async () => {
    mkdirSync(path.join(root, "scenes/entry"), { recursive: true });
    const custom = "scenes/entry/index.tsx";
    writeFileSync(path.join(root, custom), page());
    const loc = { ...locator(), file: custom };
    expect(await api.checkMermaidConvertible({ ...ctx, pagesDir: "scenes" }, loc)).toEqual({ ok: true, source: diagram });
    writeFileSync(path.join(root, "consumer.ts"), `export {default} from "./scenes/entry";`);
    expect(await api.checkMermaidConvertible({ ...ctx, pagesDir: "scenes" }, loc)).toMatchObject({ ok: false, reason: "imported-page" });
  });

  test("external type-only imports are erased; unresolved runtime aliases fail closed", async () => {
    writeFileSync(path.join(root, "types.ts"), `import type { Meta } from 'unresolved-type-package'; import { type Shape } from 'another-types-package'; export type { Props } from 'third-types-package';`);
    expect(await api.checkMermaidConvertible(ctx, locator())).toEqual({ ok: true, source: diagram });
    writeFileSync(path.join(root, "alias.ts"), `import Page from '@custom-page-alias';`);
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "imported-page" });
  });

  test("resolves import-only package exports without mistaking ordinary ESM dependencies for page aliases", async () => {
    mkdirSync(path.join(root, "node_modules/esm-only"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/esm-only/package.json"), JSON.stringify({ name: "esm-only", type: "module", exports: { ".": { import: "./index.js" } } }));
    writeFileSync(path.join(root, "node_modules/esm-only/index.js"), "export const noop = 0;");
    writeFileSync(path.join(root, "consumer.ts"), `import {noop} from 'esm-only';`);
    expect(await api.checkMermaidConvertible(ctx, locator())).toEqual({ ok: true, source: diagram });
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "self-page", type: "module", exports: { ".": { import: "./pages/diagram.tsx" } } }));
    symlinkSync(root, path.join(root, "node_modules/self-page"), "dir");
    writeFileSync(path.join(root, "consumer.ts"), `import Page from 'self-page';`);
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "imported-page" });
  });

  test("an incomplete bounded project scan refuses conversion without changing source", async () => {
    const original = read();
    writeFileSync(path.join(root, "large.ts"), " ".repeat(32 * 1024 * 1024 + 1));
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({ ok: false, reason: "imported-page" });
    expect(read()).toBe(original);
  });

  test("an unparseable module that mentions the page fails closed", async () => {
    const original = read();
    writeFileSync(path.join(root, "broken.ts"), 'import Page from "./pages/diagram"; const oops = ;');
    expect(await api.checkMermaidConvertible(ctx, locator())).toMatchObject({
      ok: false, reason: "imported-page", error: expect.stringMatching(/single use/i),
    });
    expect(await api.convertMermaidToShapes(ctx, request())).toMatchObject({ ok: false, reason: "imported-page" });
    expect(read()).toBe(original);
  });

  test("mirrors the actual universal-compiled module's text semantics", async () => {
    const require = createRequire(import.meta.url);
    const compiler = createRequire(require.resolve("@solidjs/vite-plugin"))("@solidjs/compiler");
    const jsx = `<mermaid>flowchart {"LR"}\n      {\`\n  A[<&gt;>]-->B\`}\n      {" &amp; "}\n    </mermaid>`;
    const source = setup(`export default () => ${jsx};`);
    const compiled = (
      await compiler.transform(source, {
        generate: "universal",
        moduleName: "renderer",
        dev: false,
        hydratable: false,
        filename: "mirror.tsx",
        sourceMap: false,
      })
    ).code;
    const ast = parseModule(compiled);
    const imports = ast.program.body.filter((n: any) => n.type === "ImportDeclaration");
    const bindings = imports.flatMap((n: any) => n.specifiers.map((s: any) => `${s.imported.name}: ${s.local.name}`)).join(",");
    const body = compiled.slice(imports.at(-1)!.end).replace("export default", "return");
    const renderer = {
      createElement: (type: string, staticProps: Record<string, unknown> = {}) => ({ type, props: { ...staticProps }, children: [] }),
      createTextNode: (text: string) => ({ type: "#text", props: { text }, children: [] }),
      insertNode: (parent: any, child: any) => parent.children.push(child),
      setProp: (node: any, key: string, value: unknown) => node.props[key] = value,
    };
    const component = new Function("renderer", `const {${bindings}} = renderer; ${body}`)(renderer);
    const rendered = mermaidSourceOf(component());
    // Solid 2's native compiler decodes JSX text entities at compile time
    // (`&gt;` → `>`, `&amp;` → `&`), unlike the 1.x Babel preset.
    expect(rendered).toBe("flowchart LR\n  A[<>>]-->B &");
    const checked = await api.checkMermaidConvertible(ctx, locator());
    expect(checked).toEqual({ ok: true, source: rendered });
  }, 30_000); // Cold-loading the native compiler can exceed 5 s on shared CI.
});

describe("source conversion transactions", () => {
  test("JSON string props never become executable source or ref bindings", async () => {
    const payload = '(()=>globalThis.unwanted())()';
    const req = request({ children: [
      { tag: "arrow", props: { start: `@ref:${payload}`, end: `{x:${payload}}`, x: "Infinity" } },
      { tag: "line", props: { points: `[${payload}]`, richText: `{x:${payload}}` } },
    ] });
    success(await api.convertMermaidToShapes(ctx, req));
    const entries = computeStructuralIds(parseModule(read()) as never).slice(1);
    for (const { node } of entries) for (const attr of (node as any).openingElement.attributes) {
      expect(attr.value.type === "StringLiteral" || attr.value.type === "JSXExpressionContainer" && attr.value.expression.type === "StringLiteral").toBe(true);
    }
  });

  test("preserves all outside bytes and attribute text, uses written AST ids, and restores exact snapshots", async () => {
    const originalTag = `<mermaid\n        x={pos().x} y={40} rotation={30} opacity={0.5}\n        onClick={handler} ref={diagramRef} data-solidraw-id="diagram"\n        preview={<rect x={2} />} code={\`\n${diagram}\n\`} source="must disappear"\n      />`;
    const original = setup(page(originalTag));
    const req = request();
    expect(await api.mermaidConversionStatus(ctx, req)).toEqual({ ok: true, state: "unknown" });
    const converted = success(await api.convertMermaidToShapes(ctx, req));
    expect(converted).toMatchObject({ txId: req.txId, written: true, stableId: "diagram", line: expect.any(Number), column: expect.any(Number), ids: ["diagram", "diagram.1", "diagram.2", "diagram.2.0", "diagram.2.1"] });
    const written = read();
    const group = computeStructuralIds(parseModule(written) as never).find((entry) => entry.id === "diagram")!.node as any;
    const replacement = written.slice(group.start, group.end);
    expect(written).toBe(original.replace(originalTag, replacement));
    expect(replacement).toContain(`x={pos().x} y={40} rotation={30} opacity={0.5}\n        onClick={handler} ref={diagramRef} data-solidraw-id="diagram"\n        preview={<rect x={2} />}`);
    expect(replacement).not.toContain(diagram);
    expect(replacement).not.toMatch(/\b(?:code|source)=|mermaid|must disappear/);
    expect(replacement).toContain("x={1.23}");
    expect(replacement).toContain('points={[{"x":0,"y":0},{"x":10.13,"y":20}]}');
    expect(computeStructuralIds(parseModule(written) as never).map((entry) => entry.id).filter((id) => id !== "diagram.0")).toEqual(converted.ids);
    expect(await api.convertMermaidToShapes(ctx, req)).toMatchObject({ ...converted, written: false });
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "converted", line: expect.any(Number), column: expect.any(Number), stableId: "diagram", ids: converted.ids });
    expect(success(await api.undoMermaidConversion(ctx, req))).toMatchObject({ written: true, stableId: "diagram", line: expect.any(Number), column: expect.any(Number) });
    expect(read()).toBe(original);
    expect(success(await api.undoMermaidConversion(ctx, req))).toMatchObject({ written: false });
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "original", line: expect.any(Number), column: expect.any(Number), stableId: "diagram" });
    expect(success(await api.redoMermaidConversion(ctx, req))).toMatchObject({ written: true, ids: converted.ids });
    expect(read()).toBe(written);
    expect(success(await api.redoMermaidConversion(ctx, req))).toMatchObject({ written: false });
    expect(ctx.onWrite).toHaveBeenCalledTimes(3);
  });

  test("converts a code-attribute diagram inside a frame and removes only mermaid-only attrs", async () => {
    const original = setup(page(`<frame name="diagram"><mermaid x={10} css={".pele { fill: red }"} code="flowchart LR; A--&gt;B" source="must go" data-note="keep" /></frame>`));
    const req = request({ expectedSource: "flowchart LR; A-->B", expectedCss: ".pele { fill: red }" });
    const converted = success(await api.convertMermaidToShapes(ctx, req));
    expect(converted).toMatchObject({ written: true, stableId: "0.0", ids: ["0.0", "0.0.0", "0.0.1", "0.0.1.0", "0.0.1.1"] });
    const written = read();
    expect(written).not.toMatch(/mermaid|\bcode=|\bsource=|\bcss=|must go|fill: red/);
    const group = computeStructuralIds(parseModule(written) as never).find((entry) => entry.id === "0.0")!.node as any;
    const replacement = written.slice(group.start, group.end);
    expect(written).toBe(original.replace(/<mermaid[^>]*\/>/, replacement));
    expect(replacement).toContain("x={10}");
    expect(replacement).toContain('data-note="keep"');
    expect(success(await api.undoMermaidConversion(ctx, req))).toMatchObject({ written: true });
    expect(read()).toBe(original);
  });

  test("refuses a CSS-only edit made after the displayed snapshot", async () => {
    const original = setup(page(`<mermaid x={10} css={".new {}"} code="flowchart LR; A--&gt;B" />`));
    const req = request({ expectedSource: "flowchart LR; A-->B", expectedCss: ".old {}" });
    expect(await api.convertMermaidToShapes(ctx, req)).toMatchObject({ ok: false, reason: "stale" });
    expect(read()).toBe(original);
  });

  test("compares expectedCss against the last duplicate css attribute, as Solid renders it", async () => {
    setup(page(`<mermaid x={10} css=".first {}" css=".last {}" code="flowchart LR; A--&gt;B" />`));
    const req = request({ expectedSource: "flowchart LR; A-->B", expectedCss: ".last {}" });
    expect(success(await api.convertMermaidToShapes(ctx, req))).toMatchObject({ written: true });
    expect(read()).not.toMatch(/\bcss=|\.first|\.last/);
  });

  test("serializes containers, arrows, draw and geo literals into parseable native JSX", async () => {
    const children: ConvertedNode[] = [
      { tag: "frame", props: { x: 1, y: 2, w: 100, h: 80, name: "Frame" }, children: [
        { tag: "rect", props: { x: 0, y: 0, w: 10, h: 10 } },
        { tag: "group", props: { x: 20, y: 20 }, children: [
          { tag: "ellipse", props: { x: 0, y: 0, w: 5, h: 5 } },
          { tag: "diamond", props: { x: 10, y: 0, w: 5, h: 5 } },
        ] },
      ] },
      { tag: "arrow", props: { x: 10, y: 20, start: { x: -1, y: 0 }, end: { x: 10.126, y: 20 }, bend: 1 } },
      { tag: "draw", props: { segments: [{ type: "free", points: [{ x: 1.234, y: 2, z: 0.5 }] }] } },
    ];
    const original = setup();
    const req = request({ children });
    const converted = success(await api.convertMermaidToShapes(ctx, req));
    const written = read();
    expect(converted.ids[0]).toBe(converted.stableId);
    expect(written).toContain("<frame");
    expect(written).toContain("<arrow");
    expect(written).toContain("<draw");
    expect(written).toContain('start={{"x":-1,"y":0}}');
    expect(written).toContain('segments={[{"type":"free","points":[{"x":1.234,"y":2,"z":0.5}]}]}');
    expect(() => parseModule(written)).not.toThrow();
    success(await api.undoMermaidConversion(ctx, req));
    expect(read()).toBe(original);
  });

  test("reads eligibility and expected source inside the serialized disk lock", async () => {
    const req = request();
    const changed = page().replace("A-->B", "A-->C");
    const save = commitSource(full, () => ({ ok: true, content: changed }));
    const result = api.convertMermaidToShapes(ctx, req);
    await save;
    expect(await result).toMatchObject({ ok: false, reason: "stale" });
    expect(read()).toBe(changed);
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "unknown" });
  });

  test.each([
    [], [{ tag: "rect", props: {} }],
    [{ tag: "mermaid", props: {} }, nodes[0]],
    [{ tag: "script", props: {} }, nodes[0]],
    [{ tag: "rect", props: {}, children: [] }, nodes[0]],
    [{ tag: "group", props: {}, children: [nodes[0]] }, nodes[0]],
    [{ tag: "rect", props: { "bad-name": 1 } }, nodes[0]],
    [{ tag: "rect", props: { onClick: "handler" } }, nodes[0]],
    [{ tag: "rect", props: { onMouseDown: "handler" } }, nodes[0]],
    [{ tag: "rect", props: { ref: "ref" } }, nodes[0]],
    [{ tag: "rect", props: { children: "text" } }, nodes[0]],
    [{ tag: "rect", props: { "data-solidraw-id": "id" } }, nodes[0]],
    [{ tag: "rect", props: { x: Infinity } }, nodes[0]],
    [{ tag: "rect", props: { points: [{ x: NaN }] } }, nodes[0]],
    [{ tag: "rect", props: { x: null } }, nodes[0]],
    [{ tag: "rect", props: { x: undefined } }, nodes[0]],
    [{ tag: "rect", props: { x: () => 1 } }, nodes[0]],
    [{ tag: "rect", props: { x: new Date() } }, nodes[0]],
    [{ tag: "rect", props: { data: Array.from({ length: 65 }).reduce((v) => [v], [] as unknown[]) } }, nodes[0]],
    [{ tag: "rect", props: { text: "x".repeat(1024 * 1024) } }, nodes[0]],
    Array.from({ length: 5000 }, () => ({ tag: "rect", props: {} })),
  ])("rejects invalid generated data without writing %#", async (...children) => {
    // test.each spreads an array row into arguments; that is the children list.
    const before = read();
    expect(await api.convertMermaidToShapes(ctx, request({ children }))).toMatchObject({ ok: false, reason: "invalid" });
    expect(read()).toBe(before);
    expect(ctx.onWrite).not.toHaveBeenCalled();
  });

  test.each([
    (s: string) => s.replace("x={1.23}", "x={5}"),
    (s: string) => s.replace('color="black"', 'color="red"'),
    (s: string) => s.replace(/<rect x=\{1\.23\}[^>]*\/>/, ""),
    (s: string) => s.replace("</group>", "<ellipse /></group>"),
    (s: string) => {
      const group = computeStructuralIds(parseModule(s) as never)[0].node as any;
      const copy = s.slice(group.start, group.end);
      return s.slice(0, group.start) + "<ellipse />" + copy + copy + s.slice(group.end);
    },
  ])("refuses undo of changed native shapes %#", async (edit) => {
    const req = request(); success(await api.convertMermaidToShapes(ctx, req));
    const changed = edit(read()); writeFileSync(full, changed);
    expect(await api.undoMermaidConversion(ctx, req)).toMatchObject({ ok: false, reason: "diverged" });
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "diverged" });
    expect(read()).toBe(changed);
  });

  test("undo tolerates formatting, shifted ids, rotation drift and auto-added generated refs together", async () => {
    const original = setup(page(tag.replace("x={40}", "rotation={30} x={40}")));
    const req = request(); success(await api.convertMermaidToShapes(ctx, req));
    const written = read();
    const reformatted = written.replace("<>\n", "<>\n<ellipse />\n").replace("rotation={30}", "rotation = {29.999999999999996}")
      .replace("<rect x={1.23}", "<rect ref={rectRef}\n  x = { 1.23 }").replace('color="black"', 'color={"black"}');
    writeFileSync(full, reformatted);
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "converted", stableId: "1", ids: ["1", "1.0", "1.1", "1.1.0", "1.1.1"] });
    success(await api.undoMermaidConversion(ctx, req));
    expect(read()).toBe(original.replace("<>\n", "<>\n<ellipse />\n"));
    success(await api.redoMermaidConversion(ctx, req));
    expect(read()).toBe(written.replace("<>\n", "<>\n<ellipse />\n"));
  });

  test("redo refuses an edited original diagram and unknown transactions never write", async () => {
    const req = request(); success(await api.convertMermaidToShapes(ctx, req));
    success(await api.undoMermaidConversion(ctx, req));
    const changed = read().replace("A-->B", "A-->D"); writeFileSync(full, changed);
    expect(await api.redoMermaidConversion(ctx, req)).toMatchObject({ ok: false, reason: "diverged" });
    expect(await api.undoMermaidConversion(ctx, { txId: "unknown" })).toMatchObject({ ok: false, reason: "unknown-transaction" });
    expect(await api.redoMermaidConversion(ctx, { txId: "unknown" })).toMatchObject({ ok: false, reason: "unknown-transaction" });
    expect(read()).toBe(changed);
  });

  test("concurrent retries write exactly once and reuse of a txId cannot target another file", async () => {
    const req = request();
    const results = await Promise.all(Array.from({ length: 5 }, () => api.convertMermaidToShapes(ctx, req)));
    expect(results.filter((r) => r.ok && r.written)).toHaveLength(1);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await api.convertMermaidToShapes(ctx, { ...req, file: "pages/other.tsx" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(ctx.onWrite).toHaveBeenCalledTimes(1);
  });

  test("trailing-slash roots and failing notifications cannot hide a committed transaction", async () => {
    ctx = { ...ctx, root: root + "/", onWrite: () => { throw new Error("notification failed"); } };
    const req = request(), before = read();
    success(await api.convertMermaidToShapes(ctx, req));
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "converted" });
    success(await api.undoMermaidConversion(ctx, req));
    expect(read()).toBe(before);
    success(await api.redoMermaidConversion(ctx, req));
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "converted" });
  });

  test("atomic rename failures preserve source and do not publish half-applied history", async () => {
    const before = read(), req = request();
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("simulated write failure"));
    expect(await api.convertMermaidToShapes(ctx, req)).toMatchObject({ ok: false, reason: "write-failed" });
    expect(read()).toBe(before);
    expect(readdirSync(path.dirname(full))).toEqual(["diagram.tsx"]);
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "unknown" });
    success(await api.convertMermaidToShapes(ctx, req)); const converted = read();
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("simulated undo write failure"));
    expect(await api.undoMermaidConversion(ctx, req)).toMatchObject({ ok: false, reason: "write-failed" });
    expect(read()).toBe(converted);
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "converted" });
    success(await api.undoMermaidConversion(ctx, req));
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("simulated redo write failure"));
    expect(await api.redoMermaidConversion(ctx, req)).toMatchObject({ ok: false, reason: "write-failed" });
    expect(read()).toBe(before);
    expect(await api.mermaidConversionStatus(ctx, req)).toMatchObject({ state: "original" });
  });

  test("bounded history evicts old transactions explicitly instead of confusing them with failed writes", async () => {
    let first = "", last = "";
    for (let i = 0; i < 129; i++) {
      setup(); const req = request();
      if (!i) first = req.txId;
      last = req.txId;
      success(await api.convertMermaidToShapes(ctx, req));
    }
    expect(await api.mermaidConversionStatus(ctx, { txId: first })).toEqual({ ok: true, state: "unknown" });
    expect(await api.undoMermaidConversion(ctx, { txId: first })).toMatchObject({ ok: false, reason: "unknown-transaction" });
    expect(await api.mermaidConversionStatus(ctx, { txId: last })).toMatchObject({ ok: true, state: "converted" });
  });
});
