import type { Editor, TLShape } from "tldraw";
import { postPatch, richTextToPlain, type PatchProps } from "./design-bridge";

export type SolidrawMeta = {
  file: string;
  line: number;
  column: number;
  id: string;
};

export function metaFromShape(meta: Record<string, unknown> | undefined): SolidrawMeta | undefined {
  if (!meta) return undefined;
  const id = String(meta.solidrawSource ?? "");
  if (!id) return undefined;
  const file = String(meta.solidrawFile ?? "");
  const line = Number(meta.solidrawLine ?? 0);
  const column = Number(meta.solidrawColumn ?? 0);
  if (file) return { file, line, column, id };
  const parts = id.split(":");
  if (parts.length < 3) return undefined;
  const col = Number(parts.pop());
  const ln = Number(parts.pop());
  const f = parts.join(":");
  return { file: f, line: ln, column: col, id };
}

function geoSize(shape: TLShape): { w: number; h: number } {
  const p = shape.props as { w?: number; h?: number };
  return { w: p.w ?? 120, h: p.h ?? 80 };
}

function shapeToPatchProps(shape: TLShape): PatchProps {
  const { w, h } = geoSize(shape);
  const props: PatchProps = {
    x: Math.round(shape.x * 100) / 100,
    y: Math.round(shape.y * 100) / 100,
  };
  const tag = String(shape.meta?.solidrawTag ?? shape.type);
  if (shape.type === "geo" || shape.type === "frame") {
    props.w = Math.round(w * 100) / 100;
    props.h = Math.round(h * 100) / 100;
  }
  if (shape.rotation) {
    props.rotation = Math.round((shape.rotation * 180) / Math.PI);
  }
  if (shape.type === "geo") {
    const p = shape.props as { color?: string; fill?: string; dash?: string };
    if (p.color) props.color = p.color;
    if (p.fill) props.fill = p.fill;
    if (p.dash) props.dash = p.dash;
  }
  if (shape.type === "text") {
    const p = shape.props as { richText?: unknown; size?: string };
    props.text = richTextToPlain(p.richText);
    if (p.size) props.fontSize = p.size;
  }
  if (shape.type === "frame") {
    const p = shape.props as { name?: string };
    if (p.name) props.name = p.name;
  }
  if (tag === "rect" && shape.meta?.solidrawRadius != null) {
    props.r = Number(shape.meta.solidrawRadius);
  }
  return props;
}

export function wireCanvasToCode(editor: Editor) {
  const pending = new Map<string, { source: SolidrawMeta; props: PatchProps }>();

  const queue = (shape: TLShape) => {
    const source = metaFromShape(shape.meta);
    if (!source) return;
    pending.set(shape.id, { source, props: shapeToPatchProps(shape) });
  };

  editor.sideEffects.registerBeforeChangeHandler("shape", (_prev, next, changeSource) => {
    if (changeSource !== "user") return next;
    queue(next);
    return next;
  });

  editor.addListener("event", (info) => {
    if (info.name !== "pointer_up" || pending.size === 0) return;
    flushPending(pending);
  });

  // Text editing on canvas (finish editing → sync `text` prop in source).
  let textEditBefore: string | null = null;
  editor.addListener("change", () => {
    const editing = editor.getEditingShapeId();
    if (editing) {
      const sh = editor.getShape(editing);
      if (sh?.type === "text" && textEditBefore === null) {
        textEditBefore = richTextToPlain((sh.props as { richText?: unknown }).richText);
      }
      return;
    }
    if (textEditBefore !== null) {
      const selected = editor.getSelectedShapes().find((s) => s.type === "text");
      if (selected) {
        const after = richTextToPlain((selected.props as { richText?: unknown }).richText);
        if (after !== textEditBefore) queue(selected);
      }
      textEditBefore = null;
      flushPending(pending);
    }
  });
}

function flushPending(pending: Map<string, { source: SolidrawMeta; props: PatchProps }>) {
  for (const { source, props } of pending.values()) {
    postPatch(source, props);
  }
  pending.clear();
}
