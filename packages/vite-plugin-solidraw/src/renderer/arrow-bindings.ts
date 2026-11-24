import type { Editor, TLArrowBinding, TLShapeId } from "tldraw";
import { nodeFile, nodeSourceId, type PlanEntry, type SolidrawNode } from "./reconcile.ts";
import { isSolidrawNode, shapeRecord } from "./shape-props.ts";
import { tagToTldrawType } from "../shared/shapes.ts";

/** Rendered layout nodes tagged with `ref={name}` by the Vite transform. */
function collectRefNodes(root: SolidrawNode | null | undefined): Map<string, SolidrawNode> {
  const nodes = new Map<string, SolidrawNode>();
  if (!root) return nodes;
  const walk = (children: SolidrawNode[]) => {
    for (const node of children) {
      const name = node.props["data-solidraw-ref"];
      if (typeof name === "string" && name && !nodes.has(name)) nodes.set(name, node);
      walk(node.children);
    }
  };
  walk(root.children);
  return nodes;
}

function terminalTarget(
  terminal: unknown,
  keyToShapeId: Map<string, TLShapeId>,
  refNodes: Map<string, SolidrawNode>,
): TLShapeId | null {
  const target = typeof terminal === "string" ? refNodes.get(terminal) : isSolidrawNode(terminal) ? terminal : null;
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
    const wantStart = terminalTarget(terminals.start, keyToShapeId, refNodes);
    const wantEnd = terminalTarget(terminals.end, keyToShapeId, refNodes);
    const existing = editor.getBindingsFromShape(arrowId, "arrow") as TLArrowBinding[];
    const byTerminal = new Map(existing.map((b) => [b.props.terminal, b]));
    const upsert = (terminal: "start" | "end", toId: TLShapeId | null) => {
      const cur = byTerminal.get(terminal);
      if (toId) {
        if (cur && cur.toId === toId) return;
        if (cur) editor.deleteBinding(cur.id);
        editor.createBinding({
          type: "arrow",
          fromId: arrowId,
          toId,
          props: {
            terminal,
            normalizedAnchor: { x: 0.5, y: 0.5 },
            isExact: false,
            isPrecise: false,
            snap: "none",
          },
        });
      } else if (cur) {
        editor.deleteBinding(cur.id);
      }
    };
    upsert("start", wantStart);
    upsert("end", wantEnd);
  }
}
