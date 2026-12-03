/**
 * Runtime schema parity: every native JSX tag exposes exactly the matching
 * `@tldraw/tlschema` prop keys plus SoliDraw's structural fields and the
 * documented bridges. The JSX side is read from `jsx.d.ts` through the
 * TypeScript checker, so this fails when the .d.ts drifts in either direction.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import ts from "typescript";
import {
  arrowBindingProps,
  arrowShapeProps,
  bookmarkShapeProps,
  drawShapeProps,
  embedShapeProps,
  frameShapeProps,
  geoShapeProps,
  groupShapeProps,
  highlightShapeProps,
  imageShapeProps,
  lineShapeProps,
  noteShapeProps,
  textShapeProps,
  videoShapeProps,
} from "@tldraw/tlschema";

const jsxPath = fileURLToPath(new URL("../jsx.d.ts", import.meta.url));

type Checker = {
  typeAlias(name: string): ts.Type | undefined;
  typeOfTag(tag: string): ts.Type | undefined;
  keys(type: ts.Type): string[];
};

function loadChecker(): Checker {
  const program = ts.createProgram([jsxPath], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(jsxPath);
  if (!source) throw new Error(`Cannot read ${jsxPath}`);

  let jsxNamespace: ts.ModuleDeclaration | undefined;
  for (const statement of source.statements) {
    if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name) && statement.name.text === "JSX") {
      jsxNamespace = statement;
      break;
    }
  }
  const intrinsicDecl = jsxNamespace?.body && ts.isModuleBlock(jsxNamespace.body)
    ? jsxNamespace.body.statements.find(
        (s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === "IntrinsicElements",
      )
    : undefined;
  if (!intrinsicDecl) throw new Error("JSX.IntrinsicElements not found");

  const aliases = new Map<string, ts.Type>();
  for (const statement of source.statements) {
    if (ts.isTypeAliasDeclaration(statement)) aliases.set(statement.name.text, checker.getTypeAtLocation(statement));
  }
  const intrinsic = checker.getTypeAtLocation(intrinsicDecl);

  return {
    typeAlias: (name) => aliases.get(name),
    typeOfTag(tag) {
      const symbol = checker.getPropertyOfType(intrinsic, tag);
      return symbol ? checker.getTypeOfSymbolAtLocation(symbol, intrinsicDecl) : undefined;
    },
    keys(type) {
      return checker.getPropertiesOfType(type).map((property) => property.name).sort();
    },
  };
}

const SHAPE_VALIDATORS: Record<string, Record<string, unknown>> = {
  text: textShapeProps,
  geo: geoShapeProps,
  note: noteShapeProps,
  arrow: arrowShapeProps,
  line: lineShapeProps,
  draw: drawShapeProps,
  highlight: highlightShapeProps,
  frame: frameShapeProps,
  group: groupShapeProps,
  image: imageShapeProps,
  video: videoShapeProps,
  bookmark: bookmarkShapeProps,
  embed: embedShapeProps,
};

const CHILDREN_TAGS = new Set(["text", "geo", "note", "arrow", "frame", "group"]);
const SRC_TAGS = new Set(["image", "video"]);
const GEO_CONVENIENCE = [
  "rect", "ellipse", "triangle", "diamond", "star",
] as const;

describe("JSX.IntrinsicElements ↔ @tldraw/tlschema", () => {
  const checker = loadChecker();
  const layout = new Set(checker.keys(checker.typeAlias("LayoutCommon")!));

  test("every native tag has exact two-way prop parity", () => {
    for (const [tag, validator] of Object.entries(SHAPE_VALIDATORS)) {
      const type = checker.typeOfTag(tag);
      expect(type, `missing <${tag}>`).toBeTruthy();
      const jsxKeys = new Set(checker.keys(type!));
      const schemaKeys = new Set(Object.keys(validator));
      const allowed = new Set<string>([...schemaKeys, ...layout]);
      if (CHILDREN_TAGS.has(tag)) allowed.add("children");
      if (SRC_TAGS.has(tag)) allowed.add("src");
      const missing = [...schemaKeys].filter((key) => !jsxKeys.has(key));
      const extra = [...jsxKeys].filter((key) => !allowed.has(key));
      expect({ tag, missing, extra }, `<${tag}> prop parity`).toEqual({ tag, missing: [], extra: [] });
    }
  });

  test("geo convenience tags accept exactly the geo props", () => {
    const geoType = checker.typeOfTag("geo");
    expect(geoType).toBeTruthy();
    const geoProps = checker.keys(geoType!);
    for (const tag of GEO_CONVENIENCE) {
      const type = checker.typeOfTag(tag);
      expect(type, `missing <${tag}>`).toBeTruthy();
      expect(checker.keys(type!), `<${tag}> props`).toEqual(geoProps);
    }
  });

  test("arrow binding props remove only `terminal`", () => {
    const type = checker.typeAlias("ArrowBindingProps");
    expect(type).toBeTruthy();
    const expected = Object.keys(arrowBindingProps).filter((key) => key !== "terminal").sort();
    expect(checker.keys(type!)).toEqual(expected);
  });
});
