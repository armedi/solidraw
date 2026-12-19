/**
 * Runtime schema parity: every native JSX tag exposes exactly the matching
 * `@tldraw/tlschema` prop keys plus SoliDraw's structural fields and the
 * documented bridges. The JSX side is read from `jsx.d.ts` through the
 * TypeScript checker, so this fails when the .d.ts drifts in either direction.
 */
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { API, type Type } from "typescript/unstable/sync";
import {
  isIdentifier,
  isInterfaceDeclaration,
  isModuleBlock,
  isModuleDeclaration,
  isTypeAliasDeclaration,
} from "typescript/unstable/ast/is";
import type { InterfaceDeclaration } from "typescript/unstable/ast";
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

const parityConfigPath = fileURLToPath(new URL("../tsconfig.parity.json", import.meta.url));
const jsxPath = fileURLToPath(new URL("../jsx.d.ts", import.meta.url));

type Checker = {
  typeAlias(name: string): Type | undefined;
  typeOfTag(tag: string): Type | undefined;
  keys(type: Type): string[];
  close(): void;
};

function loadChecker(): Checker {
  const api = new API();
  const snapshot = api.updateSnapshot({ openProjects: [parityConfigPath] });
  const project = snapshot.getProject(parityConfigPath);
  if (!project) {
    snapshot.dispose();
    api.close();
    throw new Error(`Cannot load project ${parityConfigPath}`);
  }
  const checker = project.checker;
  const source = project.program.getSourceFile(jsxPath);
  if (!source) {
    snapshot.dispose();
    api.close();
    throw new Error(`Cannot read ${jsxPath}`);
  }

  let jsxNamespace;
  for (const statement of source.statements) {
    if (isModuleDeclaration(statement) && isIdentifier(statement.name) && statement.name.text === "JSX") {
      jsxNamespace = statement;
      break;
    }
  }
  const intrinsicDecl = jsxNamespace?.body && isModuleBlock(jsxNamespace.body)
    ? jsxNamespace.body.statements.find(
        (s): s is InterfaceDeclaration => isInterfaceDeclaration(s) && s.name.text === "IntrinsicElements",
      )
    : undefined;
  if (!intrinsicDecl) {
    snapshot.dispose();
    api.close();
    throw new Error("JSX.IntrinsicElements not found");
  }

  const aliases = new Map<string, Type>();
  for (const statement of source.statements) {
    if (isTypeAliasDeclaration(statement)) {
      const type = checker.getTypeAtLocation(statement);
      if (type) aliases.set(statement.name.text, type);
    }
  }
  const intrinsic = checker.getTypeAtLocation(intrinsicDecl);
  if (!intrinsic) {
    snapshot.dispose();
    api.close();
    throw new Error("Cannot resolve JSX.IntrinsicElements type");
  }

  return {
    typeAlias: (name) => aliases.get(name),
    typeOfTag(tag) {
      const symbol = checker.getPropertyOfType(intrinsic, tag);
      return symbol ? checker.getTypeOfSymbolAtLocation(symbol, intrinsicDecl) : undefined;
    },
    keys(type) {
      return checker.getPropertiesOfType(type).map((property) => property.name).sort();
    },
    close() {
      snapshot.dispose();
      api.close();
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
  afterAll(() => checker.close());
  const layout = new Set(checker.keys(checker.typeAlias("LayoutCommon")!));
  const flowKeys = checker.keys(checker.typeAlias("FlowContainerProps")!);

  test("frame exposes the shared flow props and no other tag does", () => {
    expect(flowKeys.sort()).toEqual(["align", "direction", "gap", "justify", "padding"]);
  });

  test("every native tag has exact two-way prop parity", () => {
    for (const [tag, validator] of Object.entries(SHAPE_VALIDATORS)) {
      const type = checker.typeOfTag(tag);
      expect(type, `missing <${tag}>`).toBeTruthy();
      const jsxKeys = new Set(checker.keys(type!));
      const schemaKeys = new Set(Object.keys(validator));
      const allowed = new Set<string>([...schemaKeys, ...layout]);
      if (tag === "frame") for (const key of flowKeys) allowed.add(key);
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
