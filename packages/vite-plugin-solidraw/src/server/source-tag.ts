// @ts-nocheck — Babel AST attribute typing vs runtime parse.
import { parse } from "@babel/parser";
import MagicString from "magic-string";
import * as t from "@babel/types";
import { computeStructuralIds, isLayoutElement, jsxTagName, SOLIDRAW_ID_ATTR } from "./ids.ts";
import { sourceRevision } from "./source-revision.ts";
import { tableRows } from "./table-source.ts";

function refAttrName(opening: { attributes?: t.JSXAttribute[] }): string | null {
  for (const a of opening.attributes ?? []) {
    if (!t.isJSXAttribute(a) || !t.isJSXIdentifier(a.name) || a.name.name !== "ref") continue;
    if (a.value && t.isJSXExpressionContainer(a.value) && t.isIdentifier(a.value.expression)) {
      return a.value.expression.name;
    }
  }
  return null;
}

function unwrapExpression(expr: t.Expression | t.PrivateName): t.Expression | null {
  let e = expr as t.Node;
  for (;;) {
    if (t.isParenthesizedExpression(e)) e = e.expression;
    else if (t.isTSNonNullExpression(e)) e = e.expression;
    else if (t.isTSAsExpression(e) || t.isTSSatisfiesExpression(e) || t.isTSTypeAssertion(e)) e = e.expression;
    else break;
  }
  return t.isExpression(e) ? e : null;
}

function identifierName(expr: unknown): string | null {
  const e = unwrapExpression(expr as t.Expression);
  return e && t.isIdentifier(e) ? e.name : null;
}

/**
 * Arrow terminals written as a bare identifier (`start={geo0}`) point at a
 * `ref={geo0}` sibling. Solid 2's compiler evaluates that identifier when the
 * element is created, before refs are assigned, so the renderer cannot see the
 * node. Record the variable name and let the renderer resolve it against the
 * rendered tree instead. An object terminal (`start={{ to: geo0, … }}`) records
 * its `to` identifier the same way.
 */
function terminalVarName(opening: { attributes?: t.JSXAttribute[] }, terminal: "start" | "end"): string | null {
  for (const a of opening.attributes ?? []) {
    if (!t.isJSXAttribute(a) || !t.isJSXIdentifier(a.name) || a.name.name !== terminal) continue;
    if (!a.value || !t.isJSXExpressionContainer(a.value)) continue;
    const e = unwrapExpression(a.value.expression);
    if (!e) continue;
    const direct = identifierName(e);
    if (direct) return direct;
    if (t.isObjectExpression(e)) {
      for (const prop of e.properties) {
        if (!t.isObjectProperty(prop) || prop.computed) continue;
        const key = t.isIdentifier(prop.key) ? prop.key.name : t.isStringLiteral(prop.key) ? prop.key.value : null;
        if (key !== "to") continue;
        const value = identifierName(prop.value);
        if (value) return value;
      }
    }
  }
  return null;
}

export function parseModule(code: string) {
  return parse(code, { sourceType: "module", plugins: ["jsx", "typescript"], errorRecovery: false });
}

/** Attribute the transform puts on a static cell: `<tableId>.<row>.<col>`. */
export const CELL_ATTR = "data-solidraw-cell";
/** Marks a cell whose bare children were wrapped in a synthetic `<text>`. */
export const CELL_BARE_ATTR = "data-solidraw-cell-bare";

/**
 * Normalize a `<th>`/`<td>` whose children are not already a `<text>` into a
 * `<text>` node, in memory only. The synthetic text is what gives the cell
 * SoliDraw's rich text model (inline marks, wrapping, editing) without making
 * authors write `<text>` for plain labels.
 *
 * Never throws: an unexpected shape leaves the cell untouched rather than
 * failing the module compile (a throw here is swallowed by the plugin and
 * would silently leave every shape in the file untagged).
 */
function tableCellEdits(table: t.JSXElement, tableId: string, s: MagicString) {
  const rows = tableRows(table);
  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r].cells as t.JSXElement[];
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c];
      if (!t.isJSXElement(cell)) continue;
      try {
        const opening = cell.openingElement;
        // Cell identity travels with the table's id, so editing a neighbouring
        // cell (or any sibling element) does not renumber it.
        s.appendLeft(opening.name.end, ` ${CELL_ATTR}=${JSON.stringify(`${tableId}.${r}.${c}`)}`);
        if (opening.selfClosing) continue;
        const closing = cell.closingElement;
        if (!closing) continue;
        const children = cell.children ?? [];
        const meaningful = children.filter(
          (n) =>
            !(t.isJSXText(n) && !n.value.trim()) &&
            !(t.isJSXExpressionContainer(n) && t.isJSXEmptyExpression(n.expression)),
        );
        if (meaningful.length === 0) continue;
        const alreadyText =
          meaningful.length === 1 &&
          t.isJSXElement(meaningful[0]) &&
          t.isJSXIdentifier(meaningful[0].openingElement.name) &&
          meaningful[0].openingElement.name.name === "text";
        if (alreadyText) continue;
        s.appendLeft(opening.end, `<text ${CELL_BARE_ATTR}="">`);
        s.prependRight(closing.start, "</text>");
      } catch {
        /* Skip this cell; the module still compiles and stays otherwise tagged. */
      }
    }
  }
}

/**
 * Tag each layout element with its structural id and file, in the compiled
 * module only (the user's file on disk is never touched).
 */
export function tagLayoutElements(code: string, relFile: string) {
  const ast = parseModule(code);
  const s = new MagicString(code);
  const revision = sourceRevision(code);
  const elements = computeStructuralIds(ast as never);
  let count = 0;
  for (const { node, id } of elements) {
    const opening = node.openingElement as {
      name: { end: number };
      loc: { start: { line: number; column: number } };
      attributes: Array<{ name?: { name?: string } }>;
    };
    const hasExplicit = opening.attributes.some((a) => a.name?.name === SOLIDRAW_ID_ATTR);
    const refName = refAttrName(opening as { attributes?: t.JSXAttribute[] });
    const startVar = jsxTagName(node) === "arrow" ? terminalVarName(opening as { attributes?: t.JSXAttribute[] }, "start") : null;
    const endVar = jsxTagName(node) === "arrow" ? terminalVarName(opening as { attributes?: t.JSXAttribute[] }, "end") : null;
    const attrs = (hasExplicit ? "" : ` ${SOLIDRAW_ID_ATTR}=${JSON.stringify(id)}`) +
      ` data-solidraw-file=${JSON.stringify(relFile)}` +
      ` data-solidraw-loc="${opening.loc.start.line}:${opening.loc.start.column}"` +
      (refName ? ` data-solidraw-ref=${JSON.stringify(refName)}` : "") +
      (startVar ? ` data-solidraw-start-ref=${JSON.stringify(startVar)}` : "") +
      (endVar ? ` data-solidraw-end-ref=${JSON.stringify(endVar)}` : "");
    s.appendLeft(opening.name.end, attrs);
    // Append the revision after user props (including spreads), keeping the
    // existing locator prefix intact and making this server-owned value win.
    s.appendLeft(opening.end - (opening.selfClosing ? 2 : 1), ` data-solidraw-revision=${JSON.stringify(revision)}`);
    count++;
    if (jsxTagName(node) === "table" && isLayoutElement(node)) {
      try {
        tableCellEdits(node as t.JSXElement, id, s);
      } catch {
        /* A table that cannot be normalized stays untagged inside; never fail the module. */
      }
    }
  }
  if (count === 0) return null;
  return { code: s.toString(), map: s.generateMap({ hires: true, source: relFile.split("/").pop(), includeContent: true }) };
}
