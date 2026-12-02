import type { Editor, TLArrowBinding, TLShapeId } from "tldraw";
import { nodeFile, nodeSourceId, type PlanEntry, type SolidrawNode } from "./reconcile.ts";
import { isSolidrawNode, shapeRecord, type ArrowTerminalSpec } from "./shape-props.ts";
import { tagToTldrawType } from "../shared/shapes.ts";

/**
 * Rendered layout nodes tagged with `ref={name}` by the Vite transform, grouped
 * by name and then by file. A ref name is only unique within the scope that
 * declares it: two components may both use `let a`, one component may render
 * twice, and a `<For>` renders one ref'd node per item. Resolving a name
 * globally would bind every arrow to the first `a` in the tree; `resolveRefNode`
 * picks the nearest candidate lexically instead.
 */
export type RefIndex = Map<string, Map<string, SolidrawNode[]>>;

function refName(node: SolidrawNode): string {
  const name = node.props["data-solidraw-ref"];
  return typeof name === "string" ? name : "";
}

export function collectRefNodes(root: SolidrawNode | null | undefined): RefIndex {
  const index: RefIndex = new Map();
  if (!root) return index;
  const walk = (children: SolidrawNode[]) => {
    for (const node of children) {
      const name = refName(node);
      if (name) {
        const file = nodeFile(node);
        let byFile = index.get(name);
        if (!byFile) index.set(name, (byFile = new Map()));
        const list = byFile.get(file);
        if (list) list.push(node);
        else byFile.set(file, [node]);
      }
      walk(node.children);
    }
  };
  walk(root.children);
  return index;
}

function isAncestor(ancestor: SolidrawNode, node: SolidrawNode): boolean {
  for (let p = node.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

/** First candidate inside `scope`'s subtree, in document order. */
function firstInside(candidates: SolidrawNode[], scope: SolidrawNode): SolidrawNode | null {
  return candidates.find((c) => isAncestor(scope, c)) ?? null;
}

/**
 * Pick the ref'd node an arrow's `name` refers to, searching outward from the
 * arrow and nearest first, within the arrow's own file only:
 *
 * 1. the arrow's siblings' subtrees, nearest sibling first (the sibling just
 *    before it, then the one just after, and so on) — a `<For>` renders one
 *    ref'd rect and one arrow per item as siblings, so each item's arrow finds
 *    its own rect and not the first item's;
 * 2. then each ancestor's subtree, nearest ancestor first, looking at the
 *    children either side of the branch that leads down to the arrow — a
 *    component that renders twice keeps each instance's ref inside its own
 *    subtree, and an arrow nested deeper in the same component still reaches
 *    the ref.
 */
export function resolveRefNode(
  index: RefIndex,
  arrow: SolidrawNode,
  name: string,
  file: string,
): SolidrawNode | null {
  const candidates = index.get(name)?.get(file);
  if (!candidates?.length) return null;
  for (let scope: SolidrawNode | null = arrow; scope; scope = scope.parent) {
    const found = nearestAround(candidates, scope, name);
    if (found) return found;
  }
  return null;
}

/**
 * Search the children of `scope.parent` other than `scope`, nearest first, and
 * return the first ref'd node matching `name`. Siblings are visited outward from
 * `scope` (previous neighbour, next neighbour, …) so a per-item ref binds to its
 * own item rather than to the first item in the list.
 */
function nearestAround(
  candidates: SolidrawNode[],
  scope: SolidrawNode,
  name: string,
): SolidrawNode | null {
  const parent = scope.parent;
  if (!parent) return null;
  const at = parent.children.indexOf(scope);
  if (at < 0) return null;
  for (let step = 1; step < parent.children.length; step++) {
    const before = parent.children[at - step];
    const after = parent.children[at + step];
    for (const sibling of [before, after]) {
      if (!sibling) continue;
      if (refName(sibling) === name) return sibling;
      const found = firstInside(candidates, sibling);
      if (found) return found;
    }
  }
  return null;
}

function terminalTarget(
  terminal: unknown,
  arrow: SolidrawNode,
  index: RefIndex,
  keyToShapeId: Map<string, TLShapeId>,
): TLShapeId | null {
  const target =
    typeof terminal === "string"
      ? resolveRefNode(index, arrow, terminal, nodeFile(arrow))
      : isSolidrawNode(terminal)
        ? terminal
        : null;
  if (!target) return null;
  const id = nodeSourceId(target);
  const file = nodeFile(target);
  if (id && file) {
    const key = `${file}#${id}`;
    if (keyToShapeId.has(key)) return keyToShapeId.get(key)!;
  }
  return target.shapeId ?? null;
}

/** Sync tldraw arrow bindings from Solid `start`/`end` ref nodes after shapes exist. */
export function syncArrowBindings(
  editor: Editor,
  plan: PlanEntry[],
  keyToShapeId: Map<string, TLShapeId>,
  root?: SolidrawNode | null,
) {
  const refNodes = collectRefNodes(root);
  for (const entry of plan) {
    if (tagToTldrawType(entry.node.type) !== "arrow" || !entry.node.shapeId) continue;
    const rec = shapeRecord(entry, "" as TLShapeId);
    const terminals = rec._arrowTerminals;
    if (!terminals) continue;
    const arrowId = entry.node.shapeId;
    const existing = editor.getBindingsFromShape(arrowId, "arrow") as TLArrowBinding[];
    const byTerminal = new Map(existing.map((b) => [b.props.terminal, b]));
    const upsert = (terminal: "start" | "end", spec: typeof terminals.start) => {
      const want = withBindingDefaults(spec?.binding);
      const toId = spec ? terminalTarget(spec.target, entry.node, refNodes, keyToShapeId) : null;
      const cur = byTerminal.get(terminal);
      if (toId) {
        if (cur && cur.toId === toId) {
          const same =
            cur.props.normalizedAnchor.x === want.normalizedAnchor.x &&
            cur.props.normalizedAnchor.y === want.normalizedAnchor.y &&
            cur.props.isExact === want.isExact &&
            cur.props.isPrecise === want.isPrecise &&
            cur.props.snap === want.snap;
          if (same) return;
          editor.updateBinding({ ...cur, props: { ...cur.props, ...want } });
          return;
        }
        if (cur) editor.deleteBinding(cur.id);
        editor.createBinding({
          type: "arrow",
          fromId: arrowId,
          toId,
          props: { terminal, ...want },
        });
      } else if (cur) {
        editor.deleteBinding(cur.id);
      }
    };
    upsert("start", terminals.start);
    upsert("end", terminals.end);
  }
}

function withBindingDefaults(binding: ArrowTerminalSpec["binding"]) {
  return {
    normalizedAnchor: binding?.normalizedAnchor ?? { x: 0.5, y: 0.5 },
    isExact: binding?.isExact ?? false,
    isPrecise: binding?.isPrecise ?? false,
    snap: (binding?.snap ?? "none") as TLArrowBinding["props"]["snap"],
  };
}
