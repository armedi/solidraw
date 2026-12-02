import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { api } from "../src/server/api.ts";
import { computeStructuralIds } from "../src/server/ids.ts";
import { parseModule, tagLayoutElements } from "../src/server/source-tag.ts";

let root: string;
let full: string;
const file = "Page.tsx";
const read = () => readFileSync(full, "utf8");
const context = () => ({ root, log: () => {} });
const setup = (jsx: string) => writeFileSync(full, `export default () => (${jsx});\n`);

beforeEach(() => {
  root = mkdtempSync("/tmp/solidraw-arrow-");
  full = path.join(root, file);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("source-tag arrow terminals", () => {
  test("a bare ref records the identifier", () => {
    const out = tagLayoutElements(`export default () => <arrow start={boxA} end={boxB} />;`, "Page.tsx")!;
    expect(out.code).toContain('data-solidraw-start-ref="boxA"');
    expect(out.code).toContain('data-solidraw-end-ref="boxB"');
  });

  test("an object terminal records its `to` identifier", () => {
    const out = tagLayoutElements(
      `export default () => <arrow start={{ to: boxA, isPrecise: true }} end={{ to: (boxB), normalizedAnchor: { x: 0.25, y: 0.5 } }} />;`,
      "Page.tsx",
    )!;
    expect(out.code).toContain('data-solidraw-start-ref="boxA"');
    expect(out.code).toContain('data-solidraw-end-ref="boxB"');
  });
});

describe("patchArrowTerminal", () => {
  test("a bare ref and a point literal are written in their native forms", async () => {
    setup(`<arrow start={{x:0,y:0}} end={{x:10,y:0}} />`);
    const id = computeStructuralIds(parseModule(read()) as never)[0]!.id;
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "start", value: "@ref:boxA" }))
      .toMatchObject({ ok: true });
    expect(read()).toContain("start={boxA}");
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "end", value: '{"x":1.234,"y":2}' }))
      .toMatchObject({ ok: true });
    expect(read()).toContain("end={{ x: 1.23, y: 2 }}");
  });

  test("binding props are written as an object terminal", async () => {
    setup(`<arrow start={boxA} end={{x:10,y:0}} />`);
    const id = computeStructuralIds(parseModule(read()) as never)[0]!.id;
    const value = "@bind:" + JSON.stringify({
      to: "boxB",
      normalizedAnchor: { x: 0.25, y: 0.5 },
      isExact: true,
      isPrecise: true,
      snap: "edge",
    });
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "start", value }))
      .toMatchObject({ ok: true });
    expect(read()).toContain(
      "start={{ to: boxB, normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: \"edge\" }}",
    );
  });

  test("unparseable terminal values are refused, not executed", async () => {
    setup(`<arrow start={boxA} end={{x:10,y:0}} />`);
    const source = read();
    const id = computeStructuralIds(parseModule(read()) as never)[0]!.id;
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "start", value: "@ref:alert(1)" }))
      .toMatchObject({ ok: false });
    expect(read()).toBe(source);
  });
});

describe("computed terminals are read-only", () => {
  test("a computed start/end expression is refused", async () => {
    setup(`<arrow start={terminalFor()} end={{ x: 1, y: 2 }} />`);
    const source = read();
    const id = computeStructuralIds(parseModule(read()) as never)[0]!.id;
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "start", value: "@ref:boxA" }))
      .toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(source);
  });

  test("a computed `to` inside an object terminal is refused", async () => {
    setup(`<arrow start={{ to: refs.a }} end={{ x: 1, y: 2 }} />`);
    const source = read();
    const id = computeStructuralIds(parseModule(read()) as never)[0]!.id;
    expect(await api.patchArrowTerminal(context(), { file, stableId: id, prop: "start", value: "@ref:boxA" }))
      .toMatchObject({ ok: false, locked: true });
    expect(read()).toBe(source);
  });
});
