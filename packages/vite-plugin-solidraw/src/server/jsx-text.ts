/**
 * JSX text-content helpers shared by the table cell writer and the ordinary
 * text/geo/note/arrow write-back.
 *
 * SoliDraw stores content as tldraw rich text. Plain (mark-free, single-block)
 * content is authored as JSX children; formatted content is authored as the
 * `richText={…}` attribute. These helpers decide which form an edit takes and
 * refuse anything whose source is computed or contains nested shapes.
 */
// @ts-nocheck — Babel AST node typing vs runtime parse.
import * as t from "@babel/types";

/** Data literals are editable; executable expressions remain source-owned. */
export function isLiteralData(expr: unknown): boolean {
  if (t.isStringLiteral(expr) || t.isNumericLiteral(expr) || t.isBooleanLiteral(expr) || t.isNullLiteral(expr)) return true;
  if (t.isUnaryExpression(expr) && expr.operator === "-" && t.isNumericLiteral(expr.argument)) return true;
  if (t.isTemplateLiteral(expr)) return expr.expressions.length === 0;
  if (t.isArrayExpression(expr)) return expr.elements.every((e) => e != null && isLiteralData(e));
  if (t.isObjectExpression(expr)) return expr.properties.every((p) =>
    t.isObjectProperty(p) && !p.computed && !p.shorthand &&
    (t.isIdentifier(p.key) || t.isStringLiteral(p.key) || t.isNumericLiteral(p.key)) && isLiteralData(p.value));
  return false;
}

/** Inline rich-text tags whose children are content rather than shapes. */
export const INLINE_RICH_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "strike", "a", "code", "br"]);

/** Native tags whose children are their rich-text content. */
export const TEXT_CONTENT_TAGS = new Set([
  "text",
  "geo",
  "rect",
  "ellipse",
  "triangle",
  "diamond",
  "star",
  "note",
  "arrow",
]);

/** An attribute value that is authored as a literal. */
export function isLiteralAttribute(attr: t.JSXAttribute): boolean {
  if (attr.value == null) return true;
  if (t.isStringLiteral(attr.value)) return true;
  if (!t.isJSXExpressionContainer(attr.value)) return false;
  return isLiteralData(attr.value.expression);
}

/**
 * True when content is authored in code (an expression, a component, an inline
 * mark whose text or attributes are computed, a fragment with expressions).
 * Every level is checked, because a rewrite would otherwise silently drop
 * `<b>{row.name}</b>` or a component child.
 */
export function hasDynamicChildren(nodes: unknown[], allowed: Set<string> = INLINE_RICH_TAGS): boolean {
  for (const child of nodes ?? []) {
    if (t.isJSXExpressionContainer(child)) {
      const e = child.expression;
      if (t.isJSXEmptyExpression(e)) continue;
      if (!isLiteralData(e)) return true;
      continue;
    }
    if (t.isJSXSpreadChild(child)) return true;
    if (t.isJSXFragment(child)) {
      if (hasDynamicChildren(child.children ?? [], allowed)) return true;
      continue;
    }
    if (!t.isJSXElement(child)) continue;
    const name = child.openingElement.name;
    // A component (`<Badge />`), a member expression, or another shape is code,
    // not this element's text content.
    if (!t.isJSXIdentifier(name)) return true;
    if (["For", "Index", "Show", "Switch", "Match", "Dynamic"].includes(name.name)) return true;
    if (!allowed.has(name.name)) return true;
    if ((child.openingElement.attributes ?? []).some((a) => t.isJSXSpreadAttribute(a) || !isLiteralAttribute(a))) return true;
    if (child.openingElement.selfClosing) continue;
    if (hasDynamicChildren(child.children ?? [], allowed)) return true;
  }
  return false;
}

/**
 * Plain text of literal (mark-free) content, or null when the content cannot
 * be rewritten as a simple JSX text child.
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
      return null;
    }
    return null;
  }
  return out;
}

export type RichTextParts = { doc: string; plain: string; marked: boolean; empty: boolean };

/**
 * Split a serialized rich-text value into its plain form or its formatted
 * (`richText`) form. Multi-block docs, marks, and non-text nodes are formatted.
 */
export function richTextParts(value: unknown): RichTextParts | null {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object" || (raw as { type?: unknown }).type !== "doc") return null;
  const blocks = Array.isArray((raw as { content?: unknown }).content) ? (raw as { content: unknown[] }).content : [];
  let plain = "";
  let marked = blocks.length > 1;
  // tldraw adds `attrs: { dir: "auto" }` to blocks it creates. That is still
  // the plain children form; anything else (alignment, headings, lists) is not.
  const plainAttrs = (attrs: unknown) =>
    attrs == null ||
    (typeof attrs === "object" &&
      !Array.isArray(attrs) &&
      Object.keys(attrs as Record<string, unknown>).every((key) => key === "dir") &&
      ((attrs as Record<string, unknown>).dir === "auto" || (attrs as Record<string, unknown>).dir === "ltr"));
  for (const blockValue of blocks) {
    if (!blockValue || typeof blockValue !== "object") {
      marked = true;
      continue;
    }
    const block = blockValue as { type?: unknown; attrs?: unknown; content?: unknown };
    if (block.type !== "paragraph" || !plainAttrs(block.attrs)) {
      marked = true;
      continue;
    }
    const spans = Array.isArray(block.content) ? block.content : [];
    for (const spanValue of spans) {
      if (!spanValue || typeof spanValue !== "object") {
        marked = true;
        continue;
      }
      const span = spanValue as { type?: unknown; text?: unknown; marks?: unknown };
      if (span.type !== "text" || typeof span.text !== "string") {
        marked = true;
        continue;
      }
      if (Array.isArray(span.marks) && span.marks.length) marked = true;
      plain += span.text;
    }
  }
  return { doc: JSON.stringify(raw), plain, marked, empty: !marked && plain.length === 0 };
}

/**
 * Whether a plain value can be written as JSX text verbatim. JSX would read
 * `<`, `>`, `&` and `{` as markup, and leading/trailing space is trimmed.
 */
export function safeJsxText(text: string): boolean {
  return text.length > 0 && !/[{}<>&\n\r]/.test(text) && text === text.trim() && text.length < 400;
}

/** A JSX child for plain content: raw text when safe, otherwise a string expression. */
export function jsxTextChild(text: string): string {
  return safeJsxText(text) ? text : `{${JSON.stringify(text)}}`;
}

/**
 * Decode a canvas arrow-terminal encoding into JSX: a bare ref, an object with
 * binding props, or an unbound point. Returns the expression and the ref name.
 */
export function arrowTerminalExpression(value: string): { expr: string; refName: string } | null {
  if (value.startsWith("@ref:")) {
    const name = value.slice(5);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
    return { expr: `{${name}}`, refName: name };
  }
  if (value.startsWith("@bind:")) {
    try {
      const o = JSON.parse(value.slice(6)) as Record<string, unknown>;
      if (typeof o.to !== "string" || !/^[A-Za-z_$][\w$]*$/.test(o.to)) return null;
      const parts: string[] = [];
      const anchor = o.normalizedAnchor as { x?: unknown; y?: unknown } | undefined;
      if (anchor && typeof anchor.x === "number" && typeof anchor.y === "number") {
        const x = Math.round(anchor.x * 100) / 100;
        const y = Math.round(anchor.y * 100) / 100;
        if (x !== 0.5 || y !== 0.5) parts.push(`normalizedAnchor: { x: ${x}, y: ${y} }`);
      }
      if (o.isExact === true) parts.push(`isExact: true`);
      if (o.isPrecise === true) parts.push(`isPrecise: true`);
      if (typeof o.snap === "string" && o.snap !== "none") parts.push(`snap: ${JSON.stringify(o.snap)}`);
      // All-default binding props collapse to a bare ref.
      if (!parts.length) return { expr: `{${o.to}}`, refName: o.to };
      return { expr: `{{ to: ${o.to}, ${parts.join(", ")} }}`, refName: o.to };
    } catch {
      return null;
    }
  }
  if (value.startsWith("{")) {
    try {
      const o = JSON.parse(value) as { x?: unknown; y?: unknown };
      if (typeof o.x === "number" && typeof o.y === "number") {
        const rx = Math.round(o.x * 100) / 100;
        const ry = Math.round(o.y * 100) / 100;
        return { expr: `{{ x: ${rx}, y: ${ry} }}`, refName: "" };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export type TextRewriteResult =
  | { ok: true; content: string }
  | { ok: false; error: string; locked?: boolean };

/**
 * Rewrite a text-bearing element (`text`/`geo`/`note`/`arrow` or a cell's
 * `<text>`) from a serialized rich-text value:
 *
 * - plain content becomes JSX children; any `richText`/`text` attribute is removed;
 * - empty content clears the children and the attribute;
 * - formatted content becomes `richText={…}` and clears the children.
 *
 * Computed children, components, nested shapes, spreads, and computed value
 * attributes are refused rather than overwritten.
 */
export function rewriteTextElement(source: string, element: t.JSXElement, richTextValue: unknown): TextRewriteResult {
  const parts = richTextParts(richTextValue);
  if (!parts) return { ok: false, error: "Text is not valid rich text" };
  const opening = element.openingElement;
  const attrs = opening.attributes ?? [];
  if (attrs.some((a) => t.isJSXSpreadAttribute(a))) {
    return { ok: false, error: "This element spreads props and is read-only", locked: true };
  }
  const valueAttrs = attrs.filter(
    (a): a is t.JSXAttribute => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && (a.name.name === "text" || a.name.name === "richText"),
  );
  for (const attr of valueAttrs) {
    if (!isLiteralAttribute(attr)) {
      return { ok: false, error: "This element's text is computed and read-only", locked: true };
    }
  }
  if (hasDynamicChildren(element.children ?? [])) {
    return { ok: false, error: "This element has computed children and is read-only", locked: true };
  }

  const tag = source.slice(opening.name.start, opening.name.end);
  const bracket = opening.end - (opening.selfClosing ? 2 : 1);
  const head = removeAttributes(source.slice(opening.start, bracket), opening.start, valueAttrs).replace(/\s+$/, "");
  const suffix = parts.marked ? ` richText={${parts.doc}} />` : " />";
  const next = parts.marked || parts.empty
    ? head + suffix
    : head + ">" + jsxTextChild(parts.plain) + `</${tag}>`;
  return { ok: true, content: source.slice(0, element.start) + next + source.slice(element.end) };
}

/** Splice attribute ranges (and the whitespace before them) out of `text`. */
function removeAttributes(text: string, base: number, attrs: Array<{ start?: number | null; end?: number | null }>): string {
  const ranges = attrs
    .map((attr) => {
      let start = Number(attr.start) - base;
      const end = Number(attr.end) - base;
      while (start > 0 && /\s/.test(text[start - 1]!)) start--;
      return { start, end };
    })
    .sort((a, b) => b.start - a.start);
  for (const range of ranges) text = text.slice(0, range.start) + text.slice(range.end);
  return text;
}
