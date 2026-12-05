import { describe, expect, test } from "vitest";
import type { TLContent } from "tldraw";
import { imagesToMermaid } from "../src/client/mermaid-clipboard.ts";

function content(shapes: unknown[]): TLContent {
  return { shapes, assets: [], rootShapeIds: [] } as unknown as TLContent;
}

const live = (props: Record<string, unknown>) => ({
  id: "shape:mermaid1", typeName: "shape", type: "solidraw-mermaid", parentId: "page:page",
  index: "a1", x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1, meta: {}, props,
});

const image = (meta: unknown) => ({
  id: "shape:image1", typeName: "shape", type: "image", parentId: "page:page",
  index: "a1", x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1, meta,
  props: { w: 100, h: 50, assetId: "asset:1" },
});

describe("Mermaid clipboard paste", () => {
  test("restores source and css from an image marker", () => {
    const result = imagesToMermaid(content([image({ solidrawMermaid: { source: "flowchart LR\n A-->B", css: ".pele { fill: red }" } })]));
    expect((result.shapes[0] as any).props).toEqual({
      source: "flowchart LR\n A-->B", css: ".pele { fill: red }", w: 100, h: 50, fontReady: false,
    });
  });

  test("defaults to empty css for markers written before the prop existed", () => {
    const result = imagesToMermaid(content([image({ solidrawMermaid: { source: "graph TD\n A-->B" } })]));
    expect((result.shapes[0] as any).props.css).toBe("");
  });

  test("ignores non-string css and raw records that already carry it", () => {
    const fallback = imagesToMermaid(content([image({ solidrawMermaid: { source: "graph TD\n A-->B", css: 7 } })]));
    expect((fallback.shapes[0] as any).props.css).toBe("");
    const kept = imagesToMermaid(content([live({ source: "graph TD\n A-->B", css: ".x{}", w: 10, h: 10, fontReady: true })]));
    expect((kept.shapes[0] as any).props.css).toBe(".x{}");
  });

  test("backfills css on a raw live record from an older clipboard", () => {
    const result = imagesToMermaid(content([live({ source: "graph TD\n A-->B", w: 10, h: 10, fontReady: true })]));
    expect((result.shapes[0] as any).props).toEqual({
      source: "graph TD\n A-->B", css: "", w: 10, h: 10, fontReady: true,
    });
  });
});
