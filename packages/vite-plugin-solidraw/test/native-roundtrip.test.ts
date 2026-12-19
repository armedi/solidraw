import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { api } from "../src/server/api.ts";
import { computeStructuralIds, jsxTagName } from "../src/server/ids.ts";
import { parseModule } from "../src/server/source-tag.ts";
import { REMOVE_PROP } from "../src/shared/source-batch.ts";

let root: string, full: string;
const file = "Page.tsx";
const read = () => readFileSync(full, "utf8");
const context = () => ({ root, log: () => {} });
const setup = (jsx: string) => { const source = `export default () => (${jsx});\n`; writeFileSync(full, source); return source; };
function success<T extends { ok: boolean }>(value: T): Extract<T, { ok: true }> { expect(value).toMatchObject({ ok: true }); return value as Extract<T, { ok: true }>; }
function layouts() { return computeStructuralIds(parseModule(read()) as never).map(({ node, id }) => ({ node: node as any, id, tag: jsxTagName(node) })); }
function literal(node: any): any {
  if (["StringLiteral", "NumericLiteral", "BooleanLiteral"].includes(node.type)) return node.value;
  if (node.type === "NullLiteral") return null;
  if (node.type === "UnaryExpression") return -literal(node.argument);
  if (node.type === "ArrayExpression") return node.elements.map(literal);
  if (node.type === "ObjectExpression") return Object.fromEntries(node.properties.map((p: any) => [p.key.name ?? p.key.value, literal(p.value)]));
  throw new Error(`Not literal data: ${node.type}`);
}
function props(node: any): Record<string, any> {
  return Object.fromEntries(node.openingElement.attributes.map((a: any) => [a.name.name, a.value == null ? true : literal(a.value.type === "JSXExpressionContainer" ? a.value.expression : a.value)]));
}
beforeEach(() => { root = mkdtempSync("/tmp/solidraw-native-"); full = path.join(root, file); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("canvas API replaces recursive literal arrays and objects while refusing executable values", async () => {
  setup(`<><line points={[{x: -1, y: 2}, {x: 3, y: 4}]} /><draw segments={[{type: "free", points: [{x: 1, y: 2, z: null}]}]} /><arrow start={{x: 1, y: 2}} end={{x: 3, y: 4}} /></>`);
  success(await api.patchJsxProps(context(), { file, stableId: "0", props: { points: '[{"x":5,"y":6},{"x":7,"y":8}]' } }));
  success(await api.patchJsxProps(context(), { file, stableId: "1", props: { segments: '[{"type":"free","points":[{"x":9,"y":10}]}]' } }));
  success(await api.patchJsxProps(context(), { file, stableId: "2", props: { start: '{"x":11,"y":12}', end: '{"x":13,"y":14}' } }));
  expect(layouts().map(({ node }) => props(node))).toEqual([
    { points: [{ x: 5, y: 6 }, { x: 7, y: 8 }] }, { segments: [{ type: "free", points: [{ x: 9, y: 10 }] }] },
    { start: { x: 11, y: 12 }, end: { x: 13, y: 14 } },
  ]);
  for (const expression of ["[{x: pos.x,y: 1}]", "[{x: getX(),y: 1}]", "[...points]", "{...point}", "{x}", "{[key]: 1}", "`point ${x}`"]) {
    const original = setup(`<line points={${expression}} />`);
    expect(await api.patchJsxProps(context(), { file, stableId: "0", props: { points: "[]" } })).toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(original);
  }
});

test("richText can be inserted, parsed, and edited again through canvas API", async () => {
  setup(`<text x={0} y={0} />`);
  const rich = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Bold", marks: [{ type: "bold" }] }] }] };
  success(await api.patchJsxProps(context(), { file, stableId: "0", props: { richText: JSON.stringify(rich) } }));
  expect(props(layouts()[0].node).richText).toEqual(rich);
  rich.content[0].content[0].text = "Updated";
  success(await api.patchJsxProps(context(), { file, stableId: "0", props: { richText: JSON.stringify(rich) } }));
  expect(props(layouts()[0].node).richText).toEqual(rich);
});

test("ungroup at scene root preserves all native children, page transforms, opacity and local geometry", async () => {
  setup(`<>
    <group x={100} y={50} rotation={90} opacity={0.5}>
      <rect name="rect" x={10} y={20} rotation={10} opacity={0.5} w={20} h={10} />
      <diamond name="diamond" x={20} y={0} w={20} h={10} />
      <line name="line" points={[{x: -5, y: 1}, {x: 15, y: 3}]} />
      <arrow name="arrow" start={{x: -5, y: 1}} end={{x: 15, y: 3}} />
      <text name="text" x={30} y={40}>Hello</text>
      <draw name="draw" segments={[{type: "free", points: [{x: 2, y: 3}, {x: 4, y: 5}]}]} />
      <ellipse name="ellipse" x={5} y={10} />
      <group name="nested" x={50} y={60} rotation={20} opacity={0.25}>
        <rect name="innerA" x={3} y={4} />
        <text name="innerB" x={5} y={6}>Inner</text>
      </group>
    </group>
  </>`);
  const before = new Map(layouts().slice(1).map(({ node }) => { const p = props(node); return [p.name, p]; }));
  success(await api.unwrapJsxGroup(context(), { file, stableId: "0" }));
  const after = new Map(layouts().map(({ node }) => { const p = props(node); return [p.name, p]; }));
  expect([...after.keys()]).toEqual([...before.keys()]);
  const expected: Record<string, number[]> = { rect: [80, 60, 100, 0.25], diamond: [100, 70, 90, 0.5], line: [100, 50, 90, 0.5], arrow: [100, 50, 90, 0.5], text: [60, 80, 90, 0.5], draw: [100, 50, 90, 0.5], ellipse: [90, 55, 90, 0.5], nested: [40, 100, 110, 0.125] };
  for (const [name, [x, y, rotation, opacity]] of Object.entries(expected)) {
    const p = after.get(name)!;
    expect(p.x).toBeCloseTo(x, 10); expect(p.y).toBeCloseTo(y, 10); expect(p.rotation).toBeCloseTo(rotation, 10); expect(p.opacity).toBeCloseTo(opacity, 10);
  }
  for (const name of ["innerA", "innerB"]) expect(after.get(name)).toEqual(before.get(name));
  for (const [name, attr] of [["line", "points"], ["arrow", "start"], ["arrow", "end"], ["draw", "segments"]]) expect(after.get(name)![attr]).toEqual(before.get(name)![attr]);
});

test.each([
  `<group x={getX()}><rect /><diamond /></group>`,
  `<group rotation={angle}><rect /><diamond /></group>`,
  `<group opacity={alpha}><rect /><diamond /></group>`,
  `<group><rect x={pos.x} /><diamond /></group>`,
  `<group><rect /><Badge /></group>`,
  `<group><rect />meaningful text</group>`,
  `<group><rect />{items.map(() => <diamond />)}</group>`,
])("unsafe ungroup refuses rather than dropping content (%s)", async (jsx) => {
  const original = setup(`<>${jsx}</>`);
  expect(await api.unwrapJsxGroup(context(), { file, stableId: "0" })).toMatchObject({ ok: false, locked: true, error: expect.any(String) });
  expect(read()).toBe(original);
});

test("stack is a container for move/insert and canvas patches can remove x/y", async () => {
  setup(`<frame><stack id="s"><rect id="a" x={1} y={2} w={10} h={10} /></stack><rect id="b" x={30} y={40} w={10} h={10} /></frame>`);
  success(await api.patchJsxProps(context(), { file, stableId: "0.0.0", props: { x: REMOVE_PROP, y: REMOVE_PROP } }));
  expect(props(layouts().find(({ id }) => id === "0.0.0")!.node)).toEqual({ id: "a", w: 10, h: 10 });
  success(await api.insertJsxChild(context(), {
    file, parentLine: 0, parentColumn: 0, parentStableId: "0.0", tag: "stack",
    props: { id: "nested", direction: "row", w: "fill", gap: 8 },
  }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["frame", "stack", "rect", "stack", "rect"]);
  success(await api.moveJsxToParent(context(), {
    file, stableId: "0.1", parentLine: 0, parentColumn: 0, parentStableId: "0.0",
  }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["frame", "stack", "rect", "stack", "rect"]);
  const moved = props(layouts().find(({ node }) => props(node).id === "b")!.node);
  // The moved node is now inside the stack and carries its new literal coords.
  expect(moved.id).toBe("b");
  expect(moved.x).toBeTypeOf("number");
});

test("wrap, reorder and unwrap use the complete native layout vocabulary at the scene root", async () => {
  setup(`<><diamond /><ellipse /><arrow /><line /><draw /><text /><group><rect /><text /></group></>`);
  const wrapped = success(await api.wrapJsxChildrenInGroup(context(), { file, parentStableId: "__root__", orderedChildStableIds: ["0", "1", "2", "3", "4", "5", "6"], groupProps: { x: 0, y: 0 } }));
  success(await api.reorderJsxChildren(context(), { file, parentStableId: wrapped.stableId, orderedKeys: ["0.6", "0.5", "0.4", "0.3", "0.2", "0.1", "0.0"] }));
  expect(layouts().slice(1).map(({ tag }) => tag)).toEqual(["group", "rect", "text", "text", "draw", "line", "arrow", "ellipse", "diamond"]);
  success(await api.unwrapJsxGroup(context(), { file, stableId: wrapped.stableId }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["group", "rect", "text", "text", "draw", "line", "arrow", "ellipse", "diamond"]);
});

test.each(["__root__", "0"])("delete returns exact text and restore puts it back at layout slot under %s", async (parentStableId) => {
  const element = `<group x={10} y={20}>\n  <line points={[{x:0,y:0},{x:20,y:10}]} />\n  <text>keep this formatting</text>\n</group>`;
  setup(parentStableId === "__root__" ? `<><rect /><Badge />${element}<ellipse /></>` : `<frame><rect /><Badge />${element}<ellipse /></frame>`);
  const stableId = parentStableId === "__root__" ? "1" : "0.1";
  const deleted = success(await api.deleteJsxElement(context(), { file, stableId }));
  expect(deleted.removed).toEqual({ text: element, parentStableId, index: 1 });
  expect(read()).not.toContain(element);
  const restored = success(await api.restoreJsxElement(context(), { file, parentStableId, ...deleted.removed }));
  expect(restored).toMatchObject({ line: expect.any(Number), column: expect.any(Number), stableId });
  const node = layouts().find(({ id }) => id === stableId)!.node;
  expect(read().slice(node.start, node.end)).toBe(element);
  expect(layouts().map(({ tag }) => tag)).toEqual(parentStableId === "__root__" ? ["rect", "group", "line", "text", "ellipse"] : ["frame", "rect", "group", "line", "text", "ellipse"]);
  const before = read();
  expect(await api.restoreJsxElement(context(), { file, parentStableId, index: 0, text: "<rect" })).toMatchObject({ ok: false });
  expect(await api.restoreJsxElement(context(), { file, parentStableId, index: 99, text: element })).toMatchObject({ ok: false });
  expect(read()).toBe(before);
});

test("restore supports an emptied/self-closing parent and retains non-layout siblings", async () => {
  setup(`<frame />`);
  success(await api.restoreJsxElement(context(), { file, parentStableId: "0", index: 0, text: `<arrow start={{x:1,y:2}} end={{x:3,y:4}} />` }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["frame", "arrow"]);
  success(await api.deleteJsxElement(context(), { file, stableId: "0.0" }));
  success(await api.restoreJsxElement(context(), { file, parentStableId: "0", index: 0, text: `<line points={[{x:0,y:0},{x:1,y:1}]} />` }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["frame", "line"]);
});

test("delete/restore and ungroup also support a sole returned group with an identifier default export", async () => {
  const element = `<group x={10} y={20}><rect x={1} /><diamond x={2} /></group>`;
  writeFileSync(full, `const Page = () => ${element}; export default Page;`);
  const deleted = success(await api.deleteJsxElement(context(), { file, stableId: "0" }));
  expect(deleted.removed).toEqual({ text: element, parentStableId: "__root__", index: 0 });
  expect(layouts()).toHaveLength(0);
  success(await api.restoreJsxElement(context(), { file, ...deleted.removed }));
  expect(read()).toContain(element);
  success(await api.unwrapJsxGroup(context(), { file, stableId: "0" }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["rect", "diamond"]);
  expect(layouts().map(({ node }) => props(node).x)).toEqual([11, 12]);
  // A directly returned group (without a fragment) is safe to hoist too.
  writeFileSync(full, `export default () => ${element};`);
  success(await api.unwrapJsxGroup(context(), { file, stableId: "0" }));
  expect(layouts().map(({ tag }) => tag)).toEqual(["rect", "diamond"]);
});
