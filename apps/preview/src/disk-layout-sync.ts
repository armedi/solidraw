import type { Editor } from "tldraw";
import { bumpReconcile } from "./solidraw-sync-metrics.ts";

export type DiskNodeLayout = {
  stableId: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  r?: number;
  rotation?: number;
  text?: string;
};

function readNumericProp(tag: string, name: string): number | undefined {
  const re = new RegExp(`${name}=\\{([^}]+)\\}`);
  const m = tag.match(re);
  if (!m) return undefined;
  const n = Number(m[1].trim());
  return Number.isFinite(n) ? n : undefined;
}

function readStringProp(tag: string, name: string): string | undefined {
  const brace = tag.match(new RegExp(`${name}=\\{"([^"]*)"\\}`));
  if (brace) return brace[1];
  const plain = tag.match(new RegExp(`${name}="([^"]*)"`));
  return plain?.[1];
}

/** Extract layout literals from JSX/TSX source (stable-id tagged opening tags). */
export function extractDiskLayouts(source: string): DiskNodeLayout[] {
  const out: DiskNodeLayout[] = [];
  const tagRe = /<\s*[\w.]+\s[^>]*data-solidraw-id=\{?"([^"{}]+)"\}?[^>]*\/?>/gs;
  for (const m of source.matchAll(tagRe)) {
    const tag = m[0];
    const stableId = m[1];
    out.push({
      stableId,
      x: readNumericProp(tag, "x"),
      y: readNumericProp(tag, "y"),
      w: readNumericProp(tag, "w"),
      h: readNumericProp(tag, "h"),
      r: readNumericProp(tag, "r"),
      rotation: readNumericProp(tag, "rotation"),
      text: readStringProp(tag, "text"),
    });
  }
  return out;
}

export function applyDiskLayoutsToEditor(editor: Editor, layouts: DiskNodeLayout[]) {
  if (!layouts.length) return;
  editor.run(() => {
    const byStable = new Map(
      editor.getCurrentPageShapes().map((s) => [String(s.meta?.solidrawStableId ?? ""), s]),
    );
    for (const layout of layouts) {
      const shape = byStable.get(layout.stableId);
      if (!shape) continue;
      const patch: Record<string, unknown> = { id: shape.id, type: shape.type };
      if (layout.x != null) patch.x = layout.x;
      if (layout.y != null) patch.y = layout.y;
      if (layout.rotation != null) patch.rotation = (layout.rotation * Math.PI) / 180;
      const props = { ...(shape.props as Record<string, unknown>) };
      if (layout.w != null) props.w = layout.w;
      if (layout.h != null) props.h = layout.h;
      if (layout.r != null) props.r = layout.r;
      if (layout.text != null && shape.type === "text") {
        props.richText = [{ type: "paragraph", children: [{ text: layout.text }] }];
      }
      patch.props = props;
      editor.updateShape(patch as never);
    }
  });
  bumpReconcile();
}
