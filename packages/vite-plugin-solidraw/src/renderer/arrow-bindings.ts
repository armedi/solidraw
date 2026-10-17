import type { Editor, TLArrowBinding, TLShapeId } from "tldraw";
import type { PlanEntry } from "./reconcile.ts";
import { isSolidrawNode, shapeRecord } from "./shape-props.ts";
import { tagToTldrawType } from "../shared/shapes.ts";

function targetShapeId(entry: PlanEntry, terminal: unknown, keyToShapeId: Map<string, TLShapeId>): TLShapeId | null {
  if (isSolidrawNode(terminal)) {
    const id = terminal.props["data-solidraw-id"];
    const file = terminal.props["data-solidraw-file"];
    if (typeof id === "string" && typeof file === "string") {
      const key = `${file}#${id}`;
      return keyToShapeId.get(key) ?? terminal.shapeId ?? null;
    }
    return terminal.shapeId ?? null;
  }
  return null;
}

/** Sync tldraw arrow bindings from Solid `start`/`end` ref nodes after shapes exist. */
export function syncArrowBindings(editor: Editor, plan: PlanEntry[], keyToShapeId: Map<string, TLShapeId>) {
  for (const entry of plan) {
    if (tagToTldrawType(entry.node.type) !== "arrow" || !entry.node.shapeId) continue;
    const rec = shapeRecord(entry, "" as TLShapeId);
    const terminals = rec._arrowTerminals;
    if (!terminals) continue;
    const arrowId = entry.node.shapeId;
    const wantStart = targetShapeId(entry, terminals.start, keyToShapeId);
    const wantEnd = targetShapeId(entry, terminals.end, keyToShapeId);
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
