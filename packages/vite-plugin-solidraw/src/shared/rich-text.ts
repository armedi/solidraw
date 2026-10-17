import { toRichText, type TLRichText } from "tldraw";

export type RichNode = { type: string; props: Record<string, unknown>; children: RichNode[] };

function textLeaf(s: string) {
  return { type: "#text", props: { text: s }, children: [] as RichNode[] };
}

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

export function richTextFromProp(prop: unknown, children: RichNode[], fallbackText?: string): TLRichText {
  if (prop && typeof prop === "object" && (prop as TLRichText).type === "doc") return prop as TLRichText;
  if (typeof prop === "string" && prop.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(prop) as TLRichText;
      if (parsed?.type === "doc") return parsed;
    } catch {
      /* fall through */
    }
  }
  if (children.length) return richTextFromChildren(children, fallbackText);
  return toRichText(fallbackText ?? String(prop ?? ""));
}

/** Serialize richText for JSX `richText={...}` prop (single-quoted JSON in expression). */
export function richTextToSourceLiteral(doc: unknown): string {
  return JSON.stringify(doc);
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
