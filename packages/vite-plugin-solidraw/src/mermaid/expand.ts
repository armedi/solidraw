/**
 * Expand a `<mermaid>` layout node into native shape nodes.
 * Layout is cached by source text. A diagram keeps its previous parts until
 * the new layout arrives so shape ids survive a text edit.
 */
import type { MermaidPart } from "./svg-to-parts.ts";
import { renderMermaidParts } from "./render-mermaid.ts";
import type { SolidrawNode } from "../renderer/reconcile.ts";

type CacheEntry = { source: string; parts: MermaidPart[] };

const bySource = new Map<string, MermaidPart[]>();
const byInstance = new Map<string, CacheEntry>();
const inflight = new Set<string>();

let listener: (() => void) | null = null;

export function setMermaidLayoutListener(fn: () => void) {
  listener = fn;
}

/** Solid's JSX transform escapes `<` in text. Diagram source must see the real characters. */
function unescapeDiagramSource(source: string): string {
  return source.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function mermaidSourceOf(node: SolidrawNode): string {
  const code = node.props.code ?? node.props.source;
  const raw =
    typeof code === "string" && code.trim()
      ? code
      : node.children
          .filter((c) => c.type === "#text")
          .map((c) => String(c.props.text ?? ""))
          .join("");
  return unescapeDiagramSource(raw.replace(/^\n/, "").replace(/\s+$/, ""));
}

function nodeFile(node: SolidrawNode): string {
  const raw = node.props["data-solidraw-file"];
  return typeof raw === "string" ? raw : "";
}

function nodeSourceId(node: SolidrawNode): string {
  const raw = node.props["data-solidraw-id"];
  return typeof raw === "string" ? raw : "";
}

function instantiate(part: MermaidPart, file: string, sourceId: string, instanceKey: string, nodes: Map<string, SolidrawNode>): SolidrawNode {
  const id = `${sourceId}.${part.id}`;
  const carried = part.props.meta;
  const meta: Record<string, string | number | boolean> = {
    ...(carried && typeof carried === "object" && !Array.isArray(carried)
      ? (carried as Record<string, string | number | boolean>)
      : {}),
    solidrawMermaidPart: true,
    solidrawMermaidParent: instanceKey,
  };
  const node: SolidrawNode = {
    type: part.tag,
    props: {
      ...part.props,
      x: part.x,
      y: part.y,
      ...(part.w != null ? { w: part.w } : {}),
      ...(part.h != null ? { h: part.h } : {}),
      ...(part.text != null && part.text !== "" ? { text: part.text } : {}),
      "data-solidraw-id": id,
      "data-solidraw-file": file,
      meta,
    },
    children: [],
    parent: null,
  };
  if (part.tag === "arrow") {
    if (part.start) node.props.start = { x: part.start.x, y: part.start.y };
    if (part.end) node.props.end = { x: part.end.x, y: part.end.y };
  }
  nodes.set(part.id, node);
  for (const child of part.children) {
    const next = instantiate(child, file, sourceId, instanceKey, nodes);
    next.parent = node;
    node.children.push(next);
  }
  return node;
}

function applyBinds(part: MermaidPart, file: string, nodes: Map<string, SolidrawNode>) {
  const node = nodes.get(part.id);
  if (node?.type === "arrow") {
    const meta = node.props.meta as Record<string, string | number | boolean>;
    const start = part.startBind ? nodes.get(part.startBind) : undefined;
    const end = part.endBind ? nodes.get(part.endBind) : undefined;
    if (start) meta.solidrawBindStart = `${file}#${String(start.props["data-solidraw-id"])}`;
    if (end) meta.solidrawBindEnd = `${file}#${String(end.props["data-solidraw-id"])}`;
  }
  for (const child of part.children) applyBinds(child, file, nodes);
}

export function expandedMermaidChildren(node: SolidrawNode, instanceKey: string): SolidrawNode[] {
  const source = mermaidSourceOf(node);
  const file = nodeFile(node);
  const sourceId = nodeSourceId(node) || "m";
  if (!source) return [];
  const fresh = bySource.get(source);
  if (fresh) byInstance.set(instanceKey, { source, parts: fresh });
  else ensureMermaidLayout(source);
  const cached = fresh ?? (byInstance.get(instanceKey)?.parts);
  if (!cached) return [];
  const nodes = new Map<string, SolidrawNode>();
  const roots = cached.map((part) => instantiate(part, file, sourceId, instanceKey, nodes));
  for (const part of cached) applyBinds(part, file, nodes);
  return roots;
}

export function ensureMermaidLayout(source: string) {
  if (!source.trim() || bySource.has(source) || inflight.has(source)) return;
  if (typeof document === "undefined") return;
  inflight.add(source);
  void renderMermaidParts(source)
    .then((parts) => {
      bySource.set(source, parts);
      inflight.delete(source);
      listener?.();
    })
    .catch(() => {
      inflight.delete(source);
    });
}

export function syncMermaidSources(root: SolidrawNode | null) {
  if (!root) return;
  const walk = (nodes: SolidrawNode[]) => {
    for (const node of nodes) {
      if (node.type.toLowerCase() === "mermaid") ensureMermaidLayout(mermaidSourceOf(node));
      walk(node.children);
    }
  };
  walk(root.children);
}
