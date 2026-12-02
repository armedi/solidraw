import { toRichText, type TLRichText } from "tldraw";

export type RichNode = { type: string; props: Record<string, unknown>; children: RichNode[] };

/** Walk Solid layout children into tldraw richText (supports b/i/strong/em/u/s/a + plain text). */
export function richTextFromChildren(children: RichNode[], fallbackText?: string): TLRichText {
  type Mark = { type: string; attrs?: Record<string, unknown> };
  const spans: Array<{ text: string; marks?: Mark[] }> = [];

  const walk = (nodes: RichNode[], marks: Mark[]) => {
    for (const n of nodes) {
      if (n.type === "#text") {
        const t = String(n.props.text ?? "");
        if (t) spans.push({ text: t, marks: marks.length ? [...marks] : undefined });
        continue;
      }
      const tag = n.type.toLowerCase();
      if (tag === "br") {
        spans.push({ text: "\n", marks: marks.length ? [...marks] : undefined });
        continue;
      }
      const next = [...marks];
      if (tag === "b" || tag === "strong") next.push({ type: "bold" });
      else if (tag === "i" || tag === "em") next.push({ type: "italic" });
      else if (tag === "u") next.push({ type: "underline" });
      else if (tag === "s" || tag === "strike") next.push({ type: "strike" });
      else if (tag === "a") {
        const href = n.props.href ?? n.props.url;
        next.push({ type: "link", attrs: { href: String(href ?? "") } });
      } else if (tag === "code") next.push({ type: "code" });
      walk(n.children, next);
    }
  };

  walk(children, []);
  if (!spans.length && fallbackText) return toRichText(fallbackText);
  if (!spans.length) return toRichText("");

  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: spans.map((s) => ({
          type: "text",
          text: s.text,
          ...(s.marks?.length ? { marks: s.marks } : {}),
        })),
      },
    ],
  } as TLRichText;
}

/**
 * Whether two rich-text docs say the same thing. `attrs: { dir }` is ignored,
 * because that is the only normalization tldraw adds to a doc built from plain
 * text; everything else (paragraph/span structure, marks) must match exactly.
 */
export function sameRichTextContent(a: unknown, b: unknown): boolean {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === "attrs") {
        const attrs = child as Record<string, unknown> | null;
        if (attrs && typeof attrs === "object" && Object.keys(attrs).every((k) => k === "dir")) continue;
      }
      out[key] = strip(child);
    }
    return out;
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** A doc is plain when it has no marks and no non-`dir` block/span attributes. */
export function isPlainRichText(doc: unknown): boolean {
  return !!doc && typeof doc === "object" && (doc as TLRichText).type === "doc" && !JSON.stringify(doc).includes('"marks"');
}

/**
 * Rich text for a shape whose JSX is plain children or plain text.
 *
 * tldraw normalizes `toRichText("Hi")` to a doc whose paragraphs and text nodes
 * carry `attrs: { dir: "auto" }`, and compares a geo/note label by deep equality.
 * Rebuilding an un-annotated doc on every reconcile therefore looks like a label
 * edit and re-measures (and resizes) the shape. When the new doc says exactly
 * the same thing, the previous record's canonical doc is reused.
 */
export function richTextFromProp(prop: unknown, children: RichNode[], fallbackText?: string, prev?: unknown): TLRichText {
  if (prop && typeof prop === "object" && (prop as TLRichText).type === "doc") return prop as TLRichText;
  if (typeof prop === "string" && prop.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(prop) as TLRichText;
      if (parsed?.type === "doc") return parsed;
    } catch {
      /* fall through */
    }
  }
  if (children.length) {
    const doc = richTextFromChildren(children, fallbackText);
    if (isPlainRichText(doc) && isPlainRichText(prev) && sameRichTextContent(prev, doc)) return prev as TLRichText;
    return doc;
  }
  const text = fallbackText ?? String(prop ?? "");
  if (isPlainRichText(prev) && plainTextFromRichText(prev) === text) return prev as TLRichText;
  return toRichText(text);
}

export function plainTextFromRichText(richText: unknown): string {
  if (!richText || typeof richText !== "object") return "";
  const doc = richText as { content?: Array<{ content?: Array<{ text?: string }> }> };
  const parts: string[] = [];
  for (const block of doc.content ?? []) {
    for (const span of block.content ?? []) {
      if (span.text) parts.push(span.text);
    }
  }
  return parts.join("\n");
}
