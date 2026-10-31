/** Arrow bindings for mermaid-generated arrows (targets are computed shapes, not JSX refs). */
import type { Editor, TLArrowBinding, TLShapeId } from "tldraw";

function shapeByKey(editor: Editor, key: string) {
  return editor.getCurrentPageShapes().find((s) => s.meta?.solidrawKey === key) ?? null;
}

export function syncMermaidArrowBindings(editor: Editor) {
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== "arrow" || shape.meta?.solidrawMermaidPart !== true) continue;
    const startKey = typeof shape.meta.solidrawBindStart === "string" ? shape.meta.solidrawBindStart : "";
    const endKey = typeof shape.meta.solidrawBindEnd === "string" ? shape.meta.solidrawBindEnd : "";
    const wantStart = startKey ? shapeByKey(editor, startKey)?.id ?? null : null;
    const wantEnd = endKey ? shapeByKey(editor, endKey)?.id ?? null : null;
    const existing = editor.getBindingsFromShape(shape.id, "arrow") as TLArrowBinding[];
    const byTerminal = new Map(existing.map((b) => [b.props.terminal, b]));
    const upsert = (terminal: "start" | "end", toId: TLShapeId | null) => {
      const cur = byTerminal.get(terminal);
      if (!toId) {
        if (cur) editor.deleteBinding(cur.id);
        return;
      }
      if (cur?.toId === toId) return;
      if (cur) editor.deleteBinding(cur.id);
      editor.createBinding({
        type: "arrow",
        fromId: shape.id,
        toId,
        props: {
          terminal,
          normalizedAnchor: { x: 0.5, y: 0.5 },
          isExact: false,
          isPrecise: false,
          snap: "none",
        },
      });
    };
    upsert("start", wantStart);
    upsert("end", wantEnd);
  }
}
