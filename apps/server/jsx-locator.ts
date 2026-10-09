// @ts-nocheck — shared JSX element lookup (location + stable id).
import recast from "npm:recast@0.23.11";
import { parse } from "npm:@babel/parser@7.28.4";
import * as t from "npm:@babel/types@7.28.4";

export const SOLIDRAW_ID_ATTR = "data-solidraw-id";
export const SOLIDRAW_SOURCE_ATTR = "data-solidraw-source";

export const babelTsParser = {
  parse(source: string) {
    return parse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
      tokens: true,
    });
  },
};

export function locMatches(node, line: number, column: number) {
  if (!node?.loc) return false;
  return node.loc.start.line === line && node.loc.start.column === column;
}

export function locKey(opening) {
  return `${opening.loc.start.line}:${opening.loc.start.column}`;
}

export function readStringAttr(opening, name: string): string | undefined {
  for (const attr of opening.attributes ?? []) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
    if (attr.name.name !== name) continue;
    if (t.isStringLiteral(attr.value)) return attr.value.value;
    if (t.isJSXExpressionContainer(attr.value) && t.isStringLiteral(attr.value.expression)) {
      return attr.value.expression.value;
    }
  }
  return undefined;
}

export function elementStableKey(opening): string {
  const stable = readStringAttr(opening, SOLIDRAW_ID_ATTR);
  if (stable) return stable;
  return locKey(opening);
}

export type JsxLocator = {
  line?: number;
  column?: number;
  stableId?: string;
};

export function findJsxElementPath(ast, locator: JsxLocator) {
  let found = null;
  recast.types.visit(ast, {
    visitJSXElement(path) {
      const opening = path.node.openingElement;
      if (locator.stableId) {
        const id = readStringAttr(opening, SOLIDRAW_ID_ATTR);
        if (id === locator.stableId) {
          found = path;
          return false;
        }
      }
      if (locator.line != null && locator.column != null && locMatches(opening, locator.line, locator.column)) {
        found = path;
        return false;
      }
      this.traverse(path);
    },
  });
  return found;
}

export function parseAst(source: string) {
  try {
    return { ast: recast.parse(source, { parser: babelTsParser }) };
  } catch (e) {
    return { error: `Parse error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function validateJsxSource(
  source: string,
): { ok: true } | { ok: false; error: string } {
  const parsed = parseAst(source);
  if (parsed.error) return { ok: false, error: parsed.error };
  return { ok: true };
}

/** Best-effort `(line:col)` from a Babel/recast parse error string. */
export function parseErrorLocation(error: string): { line: number; column: number } | null {
  const m = error.match(/\((\d+):(\d+)\)/);
  if (!m) return null;
  return { line: Number(m[1]), column: Number(m[2]) };
}

export function printAst(ast) {
  try {
    return { content: recast.print(ast).code };
  } catch (e) {
    return { error: `Print error: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function newStableElementId(): string {
  return crypto.randomUUID();
}

function upsertStableIdAttr(opening) {
  const attrs = opening.attributes ?? [];
  if (readStringAttr(opening, SOLIDRAW_ID_ATTR)) return false;
  attrs.push(
    t.jsxAttribute(
      t.jsxIdentifier(SOLIDRAW_ID_ATTR),
      t.stringLiteral(newStableElementId()),
    ),
  );
  opening.attributes = attrs;
  return true;
}

/** Ensure every JSX opening tag has `data-solidraw-id` persisted in source text. */
export function ensureStableJsxIds(source: string): { content: string; changed: boolean } {
  const parsed = parseAst(source);
  if (parsed.error) return { content: source, changed: false };
  let changed = false;
  recast.types.visit(parsed.ast, {
    visitJSXOpeningElement(path) {
      if (upsertStableIdAttr(path.node)) changed = true;
      this.traverse(path);
    },
  });
  if (!changed) return { content: source, changed: false };
  const printed = printAst(parsed.ast);
  if (printed.error) return { content: source, changed: false };
  return { content: printed.content, changed: true };
}

/** Read TSX and apply stable-id defaults in memory only (no disk write). */
export async function readJsxForEdit(full: string): Promise<string> {
  const original = await Deno.readTextFile(full);
  return ensureStableJsxIds(original).content;
}
