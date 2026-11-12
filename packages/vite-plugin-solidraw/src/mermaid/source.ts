import type { SolidrawNode } from "../renderer/reconcile.ts";

/** Keep this normalization in step with the server's source transaction. */
export function mermaidSourceOf(node: SolidrawNode): string {
  const code = node.props.code ?? node.props.source;
  const raw = typeof code === "string" && code.trim()
    ? code
    : node.children.filter((c) => c.type === "#text").map((c) => String(c.props.text ?? "")).join("");
  return raw.replace(/^\n/, "").replace(/\s+$/, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
