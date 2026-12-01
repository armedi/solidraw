/** Pure helpers for mapping the rendered Solid tree onto tldraw shapes. */
import type { TLShapeId } from "tldraw";
import { isAtomicTag, tagToTldrawType } from "../shared/shapes.ts";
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

/**
 * The nearest ancestor (strictly above `node`) that renders as one atomic
 * shape, or null. Content inside an atomic shape (`<table>` cells, Mermaid
 * source) is not a layout subtree: its nodes never become shapes.
 */
export function atomicAncestor(node: SolidrawNode): SolidrawNode | null {
  for (let p = node.parent; p; p = p.parent) {
    if (isAtomicTag(p.type)) return p;
  }
  return null;
}

/** Whether this node itself renders as a tldraw shape (atomic content does not). */
export function isShapeNode(node: SolidrawNode): boolean {
  return !!shapeTypeForElement(node.type) && !atomicAncestor(node);
}

/**
 * The node whose shape record owns this node's content: the atomic ancestor
 * for table cells / Mermaid source, otherwise the nearest shape ancestor or
 * the node itself. A change inside an atomic shape must dirty the atomic
 * shape, never a descendant that has no record of its own.
 */
export function ownerNode(node: SolidrawNode): SolidrawNode | null {
  const atomic = atomicAncestor(node);
  if (atomic) return atomic;
  let cur: SolidrawNode | null = node;
  while (cur) {
    if (shapeTypeForElement(cur.type)) return cur;
    cur = cur.parent;
  }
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
      if (!isShapeNode(node)) {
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
      // An atomic shape's children are its content, never separate shapes.
      if (!isAtomicTag(node.type)) walk(node.children, key);
    }
  };
  walk(container.children, null);
  return out;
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
    if (isShapeNode(p)) return instanceKeyForNode(p, root);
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
      if (!isShapeNode(n)) {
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
      if (!isShapeNode(ch)) {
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
      if (!isAtomicTag(ch.type)) walk(ch.children);
    }
  };
  walk(root.children);
  return suffix;
}

export function planEntryForNode(node: SolidrawNode, root: SolidrawNode): PlanEntry | null {
  if (!isShapeNode(node)) return null;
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
