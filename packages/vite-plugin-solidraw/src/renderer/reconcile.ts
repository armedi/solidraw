/** Pure helpers for mapping the rendered Solid tree onto tldraw shapes. */
import type { TLShapeId } from "tldraw";
import { expandedMermaidChildren } from "../mermaid/expand.ts";
import { tagToTldrawType } from "../shared/shapes.ts";
import { signature } from "./shape-props.ts";

export type SolidrawNode = {
  type: string;
  props: Record<string, unknown>;
  children: SolidrawNode[];
  parent: SolidrawNode | null;
  shapeId?: TLShapeId;
};

export type ReconcileStats = { created: number; updated: number; deleted: number; reordered: number };

export type PlanEntry = {
  /** Instance key: structural id (+ `~n` for repeated instances of one JSX node). */
  key: string;
  sourceId: string;
  file: string;
  node: SolidrawNode;
  parentKey: string | null;
  siblingIndex: number;
};

/** @deprecated use tagToTldrawType from shared/shapes */
export function shapeTypeForElement(type: string): string | null {
  const t = tagToTldrawType(type);
  if (t) return t;
  if (type.toLowerCase() === "rect") return "geo";
  return null;
}

export function nodeSourceId(node: SolidrawNode): string {
  const raw = node.props["data-solidraw-id"];
  return typeof raw === "string" ? raw : "";
}

export function nodeFile(node: SolidrawNode): string {
  const raw = node.props["data-solidraw-file"];
  return typeof raw === "string" ? raw : "";
}

/**
 * Flatten the tree into a pre-order plan (parents before children). Keys are
 * deterministic for a given source, so a prop-only edit maps every node onto
 * the shape it had before.
 */
export function buildPlan(container: SolidrawNode): PlanEntry[] {
  const out: PlanEntry[] = [];
  const seen = new Map<string, number>();
  let anon = 0;
  const walk = (nodes: SolidrawNode[], parentKey: string | null) => {
    let siblingIndex = 0;
    for (const node of nodes) {
      if (node.type === "#text") continue;
      if (!shapeTypeForElement(node.type)) {
        walk(node.children, parentKey);
        continue;
      }
      const sourceId = nodeSourceId(node);
      const file = nodeFile(node);
      const base = sourceId ? `${file}#${sourceId}` : `anon:${anon++}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const key = n === 0 ? base : `${base}~${n}`;
      out.push({ key, sourceId, file, node, parentKey, siblingIndex: siblingIndex++ });
      if (node.type.toLowerCase() === "mermaid") {
        const generated = expandedMermaidChildren(node, key);
        for (const child of generated) child.parent = node;
        walk(generated, key);
      }
      walk(node.children, key);
    }
  };
  walk(container.children, null);
  return out;
}

/**
 * Plan key for a layout node that exists in the live tree (not a generated
 * mermaid part). Matches `buildPlan` for those nodes.
 */
export function findLayoutNodeByKey(root: SolidrawNode | null, key: string): SolidrawNode | null {
  if (!root || !key) return null;
  const seen = new Map<string, number>();
  let anon = 0;
  const walk = (nodes: SolidrawNode[]): SolidrawNode | null => {
    for (const node of nodes) {
      if (node.type === "#text") continue;
      if (!shapeTypeForElement(node.type)) {
        const nested = walk(node.children);
        if (nested) return nested;
        continue;
      }
      const sourceId = nodeSourceId(node);
      const file = nodeFile(node);
      const base = sourceId ? `${file}#${sourceId}` : `anon:${anon++}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const nodeKey = n === 0 ? base : `${base}~${n}`;
      if (nodeKey === key) return node;
      const nested = walk(node.children);
      if (nested) return nested;
    }
    return null;
  };
  return walk(root.children);
}

export function textOf(node: SolidrawNode): string {
  if (node.props.text != null) return String(node.props.text);
  return node.children.filter((c) => c.type === "#text").map((c) => String(c.props.text ?? "")).join("");
}

/** Content signature: tag + file + literal props (excluding ids/locations). */
export function contentSignature(entry: Pick<PlanEntry, "node" | "file">): string {
  return signature(entry as PlanEntry);
}

export function layoutParentKey(node: SolidrawNode, root: SolidrawNode | null): string | null {
  let p = node.parent;
  while (p && p !== root) {
    if (shapeTypeForElement(p.type)) return instanceKeyForNode(p, root);
    p = p.parent;
  }
  return null;
}

/** Instance key for one layout node (no `~n`; caller handles duplicate instances). */
export function instanceKeyForNode(node: SolidrawNode, root: SolidrawNode | null): string {
  const sourceId = nodeSourceId(node);
  const file = nodeFile(node);
  if (sourceId) return `${file}#${sourceId}`;
  return `anon:${node.type}:${layoutParentKey(node, root) ?? "root"}`;
}

export function siblingIndexAmongLayout(node: SolidrawNode): number {
  const parent = node.parent;
  if (!parent) return 0;
  let siblingIndex = 0;
  const walk = (nodes: SolidrawNode[]): boolean => {
    for (const n of nodes) {
      if (n === node) return true;
      if (n.type === "#text") continue;
      if (!shapeTypeForElement(n.type)) {
        if (walk(n.children)) return true;
        continue;
      }
      siblingIndex++;
    }
    return false;
  };
  walk(parent.children);
  return siblingIndex;
}

export function instanceSuffixForNode(node: SolidrawNode, root: SolidrawNode): number {
  const sourceId = nodeSourceId(node);
  const file = nodeFile(node);
  if (!sourceId) return 0;
  const base = `${file}#${sourceId}`;
  let n = 0;
  let suffix = 0;
  const walk = (nodes: SolidrawNode[]) => {
    for (const ch of nodes) {
      if (ch.type === "#text") continue;
      if (!shapeTypeForElement(ch.type)) {
        walk(ch.children);
        continue;
      }
      const key = `${nodeFile(ch)}#${nodeSourceId(ch)}`;
      if (key === base) {
        if (ch === node) {
          suffix = n;
          return;
        }
        n++;
      }
      walk(ch.children);
    }
  };
  walk(root.children);
  return suffix;
}

export function planEntryForNode(node: SolidrawNode, root: SolidrawNode): PlanEntry | null {
  if (!shapeTypeForElement(node.type)) return null;
  const sourceId = nodeSourceId(node);
  const file = nodeFile(node);
  const suffix = instanceSuffixForNode(node, root);
  const base = sourceId ? `${file}#${sourceId}` : instanceKeyForNode(node, root);
  const key = suffix === 0 ? base : `${base}~${suffix}`;
  return {
    key,
    sourceId,
    file,
    node,
    parentKey: layoutParentKey(node, root),
    siblingIndex: siblingIndexAmongLayout(node),
  };
}

/** Match plan entries to shapes removed in the same batch (reuse shape ids). */
export function matchBatchEntries(
  entries: PlanEntry[],
  removedShapes: Map<string, { shapeId: TLShapeId; meta: Record<string, unknown>; type: string }>,
): Map<PlanEntry, TLShapeId> {
  const matched = new Map<PlanEntry, TLShapeId>();
  const pool = new Map(removedShapes);

  const take = (entry: PlanEntry, key: string) => {
    const s = pool.get(key);
    if (!s) return false;
    matched.set(entry, s.shapeId);
    pool.delete(key);
    return true;
  };

  const typeOk = (entry: PlanEntry, key: string) => {
    const s = pool.get(key);
    if (!s) return false;
    const want = tagToTldrawType(entry.node.type) ?? shapeTypeForElement(entry.node.type);
    if (s.type === want) return true;
    return want === "geo" && s.type === "solidraw-rect";
  };

  for (const entry of entries) {
    if (typeOk(entry, entry.key) && pool.get(entry.key)!.meta?.solidrawSig === contentSignature(entry)) {
      take(entry, entry.key);
    }
  }

  const bySig = new Map<string, string[]>();
  for (const [key, s] of pool) {
    const sig = String(s.meta?.solidrawSig ?? "");
    if (sig) bySig.set(sig, [...(bySig.get(sig) ?? []), key]);
  }
  for (const entry of entries) {
    if (matched.has(entry)) continue;
    const sig = contentSignature(entry);
    const list = bySig.get(sig);
    while (list?.length) {
      const k = list.shift()!;
      if (pool.has(k) && typeOk(entry, k)) {
        take(entry, k);
        break;
      }
    }
  }

  for (const entry of entries) {
    if (matched.has(entry)) continue;
    if (typeOk(entry, entry.key)) take(entry, entry.key);
  }

  return matched;
}
