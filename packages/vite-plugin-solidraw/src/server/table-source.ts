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

/** True when content is authored in code (an expression, a component, a loop). */
export function hasDynamicChildren(nodes: unknown[]): boolean {
  for (const child of nodes ?? []) {
    if (t.isJSXExpressionContainer(child)) {
      const e = child.expression;
      if (t.isJSXEmptyExpression(e) || t.isStringLiteral(e) || t.isNumericLiteral(e)) continue;
      return true;
    }
    if (t.isJSXSpreadChild(child)) return true;
    if (
      t.isJSXElement(child) &&
      t.isJSXIdentifier(child.openingElement.name) &&
      ["For", "Index", "Show", "Switch", "Match", "Dynamic"].includes(child.openingElement.name.name)
    ) {
      return true;
    }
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

/** Below this, a JSX text child is safe verbatim; otherwise use an expression. */
function safeJsxText(text: string): boolean {
  return text.length > 0 && !/[{}\n\r]/.test(text) && text === text.trim() && !/^\s|\s$/.test(text) && text.length < 400;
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
  const props = text.openingElement.attributes ?? [];
  if (props.some((a) => t.isJSXSpreadAttribute(a)) || hasDynamicChildren(text.children ?? [])) {
    return { ok: false, error: "This cell's <text> is computed and read-only", locked: true };
  }
  const valueAttr = props.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && (a.name.name === "text" || a.name.name === "richText")) as
    | t.JSXAttribute
    | undefined;
  if (valueAttr) {
    // A computed `text={…}` / `richText={…}` is source-owned.
    if (valueAttr.value && !t.isStringLiteral(valueAttr.value)) {
      return { ok: false, error: "This cell's <text> value is computed and read-only", locked: true };
    }
    const name = marked ? "richText" : "text";
    const value = marked ? `{${doc}}` : JSON.stringify(plain);
    // Replace the attribute's value (and its name, when the form switches).
    const head = name === valueAttr.name.name ? "" : `${name}=`;
    const start = name === valueAttr.name.name ? valueAttr.value!.start! : valueAttr.name.end! + 1;
    return { ok: true, content: source.slice(0, start) + head + value + source.slice(valueAttr.value!.end!) };
  }
  const attr = marked ? `richText={${doc}}` : `text=${JSON.stringify(plain)}`;
  if (text.openingElement.selfClosing) {
    const at = text.openingElement.end - 2;
    // Keep exactly one space before `/>`.
    return { ok: true, content: source.slice(0, at).replace(/\s*$/, "") + " " + attr + " />" + source.slice(text.openingElement.end) };
  }
  return replaceChildren(source, text, marked, doc, plain);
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
  const value = marked
    ? `<text richText={${doc}} />`
    : safeJsxText(plain)
      ? plain
      : `<text text={${JSON.stringify(plain)}} />`;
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
