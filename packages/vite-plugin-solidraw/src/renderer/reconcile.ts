/** Pure helpers for mapping the rendered Solid tree onto tldraw shapes. */
import type { TLShapeId } from "tldraw";
import { tagToTldrawType } from "../shared/shapes.ts";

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
      walk(node.children, key);
    }
  };
  walk(container.children, null);
  return out;
}

export function textOf(node: SolidrawNode): string {
  if (node.props.text != null) return String(node.props.text);
  return node.children.filter((c) => c.type === "#text").map((c) => String(c.props.text ?? "")).join("");
}
