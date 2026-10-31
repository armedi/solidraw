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
    const anchorOf = (terminal: "start" | "end") => {
      const prefix = terminal === "start" ? "Start" : "End";
      const x = shape.meta[`solidrawAnchor${prefix}X`];
      const y = shape.meta[`solidrawAnchor${prefix}Y`];
      if (typeof x !== "number" || typeof y !== "number") return null;
      return { x, y };
    };
    const upsert = (terminal: "start" | "end", toId: TLShapeId | null) => {
      const cur = byTerminal.get(terminal);
      if (!toId) {
        if (cur) editor.deleteBinding(cur.id);
        return;
      }
      const anchor = anchorOf(terminal);
      const props = {
        terminal,
        normalizedAnchor: anchor ?? { x: 0.5, y: 0.5 },
        isExact: anchor != null,
        isPrecise: anchor != null,
        snap: "none" as const,
      };
      if (cur?.toId === toId) {
        const same =
          cur.props.isExact === props.isExact &&
          cur.props.isPrecise === props.isPrecise &&
          cur.props.normalizedAnchor.x === props.normalizedAnchor.x &&
          cur.props.normalizedAnchor.y === props.normalizedAnchor.y;
        if (!same) editor.updateBinding({ ...cur, props: { ...cur.props, ...props } });
        return;
      }
      if (cur) editor.deleteBinding(cur.id);
      editor.createBinding({
        type: "arrow",
        fromId: shape.id,
        toId,
        props,
      });
    };
    upsert("start", wantStart);
    upsert("end", wantEnd);
  }
}
