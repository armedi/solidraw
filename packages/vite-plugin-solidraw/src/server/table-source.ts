/**
 * Table source model shared by the Vite transform (Babel, in memory) and the
 * server AST patchers (recast). Both must agree on exactly one rule:
 *
 *   a table's rows are the `<tr>` elements that are direct children of the
 *   `<table>`, or direct children of a `<thead>`/`<tbody>` that is a direct
 *   child of the table, in source order; a row's cells are the `<th>`/`<td>`
 *   elements that are direct children of that row.
 *
 * A cell reached through anything else (an expression container, a component,
 * `.map()`) has no static path and is read-only on the canvas. Paths are
 * `row.column` (both zero-based) and are only meaningful in the file revision
 * that produced them, which is exactly what a source batch carries.
 */
// @ts-nocheck — Babel and recast ASTs are structurally compatible here; runtime is tested.
import * as t from "@babel/types";
import { isLiteralData, literalText } from "./patch-jsx.ts";

export type TableCellKind = "explicit" | "bare" | "empty";

export type TableRowInfo = {
  /** The `<tr>` element and its cells, in source order. */
  row: unknown;
  cells: unknown[];
};

/** The `<tr>` elements of a table, in source order (bare and sectioned rows). */
export function tableRows(table: unknown): TableRowInfo[] {
  const rows: TableRowInfo[] = [];
  const isElement = (n: unknown, name: string) =>
    t.isJSXElement(n) &&
    t.isJSXIdentifier((n as t.JSXElement).openingElement.name) &&
    (n as t.JSXElement).openingElement.name.name === name;
  const cellsOf = (row: t.JSXElement): unknown[] =>
    (row.children ?? []).filter((c) => isElement(c, "th") || isElement(c, "td"));
  const element = table as t.JSXElement | null;
  if (!t.isJSXElement(element)) return rows;
  for (const child of element.children ?? []) {
    if (isElement(child, "tr")) {
      rows.push({ row: child, cells: cellsOf(child as t.JSXElement) });
    } else if (isElement(child, "thead") || isElement(child, "tbody")) {
      for (const inner of (child as t.JSXElement).children ?? []) {
        if (isElement(inner, "tr")) rows.push({ row: inner, cells: cellsOf(inner as t.JSXElement) });
      }
    }
  }
  return rows;
}

/** The row/column the given cell element occupies, or undefined if it has no static path. */
export function cellPathOf(table: unknown, cell: unknown): string | undefined {
  const rows = tableRows(table);
  for (let r = 0; r < rows.length; r++) {
    const c = rows[r]!.cells.indexOf(cell);
    if (c >= 0) return `${r}.${c}`;
  }
  return undefined;
}

/** The cell element at a static path, or undefined. */
export function cellAtPath(table: unknown, path: string): unknown | undefined {
  const match = /^(\d+)\.(\d+)$/.exec(path);
  if (!match) return undefined;
  const row = tableRows(table)[Number(match[1])];
  return row?.cells[Number(match[2])];
}

/** Whether a cell belongs to a `<thead>` (or is a `<th>`), for header styling. */
export function isHeaderCell(table: unknown, cell: unknown): boolean {
  const element = cell as t.JSXElement;
  if (t.isJSXIdentifier(element?.openingElement?.name) && element.openingElement.name.name === "th") return true;
  const parent = tableRows(table).find((r) => r.cells.includes(cell))?.row as t.JSXElement | undefined;
  if (!parent) return false;
  const container = (table as t.JSXElement | null)?.children?.find((c) => t.isJSXElement(c) && c.children?.includes(parent));
  return !!container && t.isJSXIdentifier((container as t.JSXElement).openingElement.name) && (container as t.JSXElement).openingElement.name.name === "thead";
}

export type CellContent =
  | { kind: "explicit"; text: t.JSXElement }
  | { kind: "bare"; children: unknown[] }
  | { kind: "empty" };

/**
 * Classify a cell's children. `<td><text>…</text></td>` is explicit;
 * a cell with no children is empty; anything else is bare content that the
 * canvas edit rewrites in place.
 */
export function cellContent(cell: unknown): CellContent {
  const element = cell as t.JSXElement | null;
  if (!t.isJSXElement(element)) return { kind: "empty" };
  if (element.openingElement.selfClosing) return { kind: "empty" };
  const children = (element.children ?? []).filter(
    (c) => !(t.isJSXText(c) && !c.value.trim()) && !(t.isJSXExpressionContainer(c) && t.isJSXEmptyExpression(c.expression)),
  );
  if (children.length === 0) return { kind: "empty" };
  if (
    children.length === 1 &&
    t.isJSXElement(children[0]) &&
    t.isJSXIdentifier(children[0].openingElement.name) &&
    children[0].openingElement.name.name === "text"
  ) {
    return { kind: "explicit", text: children[0] };
  }
  return { kind: "bare", children };
}

/** Inline rich-text tags whose children are cell text rather than code. */
const INLINE_RICH_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "strike", "a", "code", "br", "text"]);

/** An attribute value that is authored as a literal (see patch-jsx `isLiteralData`). */
function isLiteralAttribute(attr: t.JSXAttribute): boolean {
  if (attr.value == null) return true;
  if (t.isStringLiteral(attr.value)) return true;
  if (!t.isJSXExpressionContainer(attr.value)) return false;
  return isLiteralData(attr.value.expression);
}

/**
 * True when content is authored in code (an expression, a component, an inline
 * mark whose text or attributes are computed, a fragment with expressions).
 * Every level is checked, because a rewritten cell would otherwise silently
 * drop `<td><b>{row.name}</b></td>` or a component child.
 */
export function hasDynamicChildren(nodes: unknown[]): boolean {
  for (const child of nodes ?? []) {
    if (t.isJSXExpressionContainer(child)) {
      const e = child.expression;
      if (t.isJSXEmptyExpression(e)) continue;
      if (!isLiteralData(e)) return true;
      continue;
    }
    if (t.isJSXSpreadChild(child)) return true;
    if (t.isJSXFragment(child)) {
      if (hasDynamicChildren(child.children ?? [])) return true;
      continue;
    }
    if (!t.isJSXElement(child)) continue;
    const name = child.openingElement.name;
    // A component (`<Badge />`) or a member expression is code, not cell text.
    if (!t.isJSXIdentifier(name)) return true;
    if (["For", "Index", "Show", "Switch", "Match", "Dynamic"].includes(name.name)) return true;
    if (!INLINE_RICH_TAGS.has(name.name)) return true;
    if ((child.openingElement.attributes ?? []).some((a) => t.isJSXSpreadAttribute(a) || !isLiteralAttribute(a))) return true;
    if (child.openingElement.selfClosing) continue;
    if (hasDynamicChildren(child.children ?? [])) return true;
  }
  return false;
}

/**
 * Plain text of literal (mark-free) cell content, or null when the content
 * cannot be rewritten as a simple JSX text child.
 */
export function plainTextOfLiteral(content: unknown[]): string | null {
  if (hasDynamicChildren(content)) return null;
  let out = "";
  for (const child of content) {
    if (t.isJSXText(child)) {
      out += child.value;
      continue;
    }
    if (t.isJSXElement(child)) {
      const name = child.openingElement.name;
      if (!t.isJSXIdentifier(name)) return null;
      // Inline marks carry rich marks; only plain <br> survives a bare rewrite.
      if (name.name === "br") {
        out += "\n";
        continue;
      }
      if (["b", "strong", "i", "em", "u", "s", "strike", "a", "code"].includes(name.name)) return null;
      return null;
    }
    return null;
  }
  return out;
}

/** A parsed literal `richText` expression worth writing as `richText={...}`. */
function literalRichText(value: string): string | null {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || parsed.type !== "doc") return null;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

/**
 * Whether a value can be written as a JSX text child verbatim. JSX would read
 * `<`, `>`, `&` and `{` as markup, and leading/trailing space is trimmed.
 */
function safeJsxText(text: string): boolean {
  return text.length > 0 && !/[{}<>&\n\r]/.test(text) && text === text.trim() && text.length < 400;
}

/**
 * Rewrite one cell's content. The cell is a literal `<th>`/`<td>`; anything
 * authored in code refuses rather than guessing.
 *
 * - explicit `<text>`: the existing `<text>` writeback, i.e. `text="…"` when
 *   the edit has no marks, `richText={…}` when it does;
 * - bare literal / empty cell: children become plain JSX text when the new
 *   value is safe, otherwise `<text text={…}/>`; a marked edit upgrades the
 *   cell to `<text richText={…} />`, matching `<text>` serialization.
 */
export function patchTableCell(source: string, cell: unknown, richTextValue: string): { ok: true; content: string } | { ok: false; error: string; locked?: boolean } {
  const element = cell as t.JSXElement;
  if (!t.isJSXElement(element)) return { ok: false, error: "Cell not found", locked: true };
  const doc = literalRichText(richTextValue);
  if (!doc) return { ok: false, error: "Cell text is not valid rich text" };
  const plain = plainRichText(doc);
  const marked = hasMarks(doc);

  const content = cellContent(element);
  if (content.kind === "explicit") {
    return patchTextElement(source, content.text, marked, doc, plain);
  }

  if (content.kind === "bare" && hasDynamicChildren(content.children)) {
    return { ok: false, error: "This cell is computed and read-only", locked: true };
  }
  return replaceChildren(source, element, marked, doc, plain);
}

/** A self-closing `<text … />` or `<text>…</text>` inside an explicit cell. */
function patchTextElement(
  source: string,
  text: t.JSXElement,
  marked: boolean,
  doc: string,
  plain: string,
): { ok: true; content: string } | { ok: false; error: string; locked?: boolean } {
  const opening = text.openingElement;
  const props = opening.attributes ?? [];
  if (props.some((a) => t.isJSXSpreadAttribute(a)) || hasDynamicChildren(text.children ?? [])) {
    return { ok: false, error: "This cell's <text> is computed and read-only", locked: true };
  }
  const valueAttr = props.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && (a.name.name === "text" || a.name.name === "richText")) as
    | t.JSXAttribute
    | undefined;
  // The form SoliDraw's own `<text>` writeback uses: `text="…"` for an
  // unmarked single line, `richText={…}` (or an expression for text that needs
  // escaping) otherwise.
  const replacement = marked || !safeAttributeText(plain)
    ? `richText={${doc}}`
    : `text=${literalText("text", plain, true)}`;
  if (valueAttr) {
    // Any literal value is rewritable, including a `richText={{…}}` or
    // `text={"a\nb"}` that an earlier edit wrote.
    if (!isLiteralAttribute(valueAttr)) {
      return { ok: false, error: "This cell's <text> value is computed and read-only", locked: true };
    }
    // Replace the whole attribute: the name changes when the form switches, and
    // a boolean `<text text />` has no value bytes of its own.
    return { ok: true, content: source.slice(0, valueAttr.start!) + replacement + source.slice(valueAttr.end!) };
  }
  // `<text>children</text>`: the value belongs in the children.
  if (!opening.selfClosing && text.closingElement) return replaceChildren(source, text, marked, doc, plain);
  const at = opening.selfClosing ? opening.end - 2 : opening.end - 1;
  // Insert before `>` / `/>`, keeping exactly one space before the closer.
  const before = source.slice(0, at).replace(/\s*$/, "");
  const after = opening.selfClosing ? " />" + source.slice(opening.end) : ">" + source.slice(opening.end);
  return { ok: true, content: before + " " + replacement + after };
}

/** True when `text="…"` can hold this value: no newline, quote, backslash or braces. */
function safeAttributeText(text: string): boolean {
  return text.length > 0 && !/["\\\n\r{}]/.test(text);
}

/** Replace an element's children with a single value node. */
function replaceChildren(
  source: string,
  element: t.JSXElement,
  marked: boolean,
  doc: string,
  plain: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const opening = element.openingElement;
  const tag = t.isJSXIdentifier(opening.name) ? opening.name.name : "";
  // A bare cell gets a text child, never a nested `<text>`; an explicit
  // `<text>` reuses its tag and gets the value as children.
  const value = tag === "text"
    ? marked || !safeJsxText(plain)
      ? `{${JSON.stringify(plain)}}`
      : plain
    : marked || !safeJsxText(plain)
      ? `<text ${marked ? `richText={${doc}}` : `text={${JSON.stringify(plain)}}`} />`
      : plain;
  if (opening.selfClosing) {
    // `<td />` → `<td>value</td>`: keep the opening tag's bytes, drop the slash.
    const openEnd = source.lastIndexOf("/>", opening.end);
    const head = source.slice(opening.start, openEnd).replace(/\s+$/, "") + ">";
    return { ok: true, content: source.slice(0, opening.start) + head + value + `</${tag}>` + source.slice(opening.end) };
  }
  const closing = element.closingElement;
  if (!closing) return { ok: false, error: "Cell has no closing tag" };
  return { ok: true, content: source.slice(0, opening.end) + value + source.slice(closing.start) };
}

function plainRichText(doc: string): string {
  try {
    const parsed = JSON.parse(doc) as { content?: Array<{ content?: Array<{ text?: string }> }> };
    const lines = (parsed.content ?? []).map((block) => (block.content ?? []).map((span) => span.text ?? "").join(""));
    return lines.join("\n");
  } catch {
    return "";
  }
}

function hasMarks(doc: string): boolean {
  return doc.includes('"marks"');
}
