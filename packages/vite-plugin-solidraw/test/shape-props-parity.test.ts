import { describe, expect, test } from "vitest";
import type { Editor, TLShape } from "tldraw";
import {
  arrowShapeProps,
  bookmarkShapeProps,
  drawShapeProps,
  embedShapeProps,
  frameShapeProps,
  geoShapeProps,
  groupShapeProps,
  highlightShapeProps,
  imageShapeProps,
  lineShapeProps,
  noteShapeProps,
  textShapeProps,
  toRichText,
  videoShapeProps,
} from "@tldraw/tlschema";
import { b64Vecs } from "tldraw";
import { arrowTerminalSpec, shapeRecord, signature } from "../src/renderer/shape-props.ts";
import { arrowTerminalExpression } from "../src/server/jsx-text.ts";
import { shapeToPatchProps } from "../src/client/shape-patch.ts";
import type { PlanEntry, SolidrawNode } from "../src/renderer/reconcile.ts";

function node(type: string, props: Record<string, unknown>, children: SolidrawNode[] = []): SolidrawNode {
  return { type, props, children, parent: null };
}
function entry(type: string, props: Record<string, unknown>, children: SolidrawNode[] = []): PlanEntry {
  return { key: `a.tsx#0`, file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0, node: node(type, props, children) };
}
const text = (value: string): SolidrawNode => ({ type: "#text", props: { text: value }, children: [], parent: null });
const plainText = (richText: unknown): string =>
  ((richText as { content?: Array<{ content?: Array<{ text?: string }> }> })?.content ?? [])
    .flatMap((block) => block.content ?? []).map((span) => span.text ?? "").join("");

const rich = toRichText("Hi");
const crop = { topLeft: { x: 0.1, y: 0.2 }, bottomRight: { x: 0.9, y: 0.8 } };
const point = (x: number, y: number, index: string) => ({ id: index, index, x, y });

const SAMPLES: Record<string, { props: Record<string, unknown>; children?: SolidrawNode[]; validator: Record<string, unknown> }> = {
  text: {
    props: { color: "red", size: "l", font: "sans", textAlign: "end", w: 100, richText: rich, scale: 2, autoSize: false },
    validator: textShapeProps,
  },
  geo: {
    props: {
      geo: "ellipse", dash: "dashed", url: "https://example.com", w: 10, h: 20, growY: 3, scale: 2,
      flipX: true, flipY: true, labelColor: "red", color: "blue", fill: "solid", size: "s", font: "mono",
      align: "end", verticalAlign: "start", richText: rich,
    },
    validator: geoShapeProps,
  },
  note: {
    props: {
      color: "red", labelColor: "blue", size: "l", font: "serif", fontSizeAdjustment: 0.5, align: "start",
      verticalAlign: "end", growY: 2, url: "https://example.com", richText: rich, scale: 2, textLastEditedBy: "user",
    },
    validator: noteShapeProps,
  },
  arrow: {
    props: {
      kind: "elbow", labelColor: "red", color: "blue", fill: "semi", dash: "dotted", size: "l",
      arrowheadStart: "triangle", arrowheadEnd: "dot", font: "mono", start: { x: 1, y: 2 }, end: { x: 3, y: 4 },
      bend: 5, richText: rich, labelPosition: 0.25, scale: 2, elbowMidPoint: 0.75,
    },
    validator: arrowShapeProps,
  },
  line: {
    props: {
      color: "red", dash: "dashed", size: "l", spline: "cubic",
      points: { a1: point(1, 2, "a1"), a2: point(3, 4, "a2") }, scale: 2,
    },
    validator: lineShapeProps,
  },
  draw: {
    props: {
      color: "red", fill: "solid", dash: "dashed", size: "l",
      segments: [{ type: "free", path: "abc", dim: 2 }], isComplete: true, isClosed: true, isPen: true,
      scale: 2, scaleX: 3, scaleY: 4,
    },
    validator: drawShapeProps,
  },
  highlight: {
    props: {
      color: "red", size: "l", segments: [{ type: "free", path: "abc" }], isComplete: true, isPen: true,
      scale: 2, scaleX: 3, scaleY: 4,
    },
    validator: highlightShapeProps,
  },
  frame: { props: { w: 10, h: 20, name: "F", color: "red" }, validator: frameShapeProps },
  group: { props: {}, validator: groupShapeProps },
  image: {
    props: {
      w: 10, h: 20, playing: true, url: "https://example.com/a.png", assetId: null, crop, flipX: true,
      flipY: true, altText: "alt",
    },
    validator: imageShapeProps,
  },
  video: {
    props: {
      w: 10, h: 20, time: 3, playing: true, autoplay: true, url: "https://example.com/a.mp4", assetId: null,
      altText: "alt",
    },
    validator: videoShapeProps,
  },
  bookmark: { props: { w: 10, h: 20, assetId: null, url: "https://example.com" }, validator: bookmarkShapeProps },
  embed: { props: { w: 10, h: 20, url: "https://example.com" }, validator: embedShapeProps },
};

describe("every tldraw prop is read and written verbatim", () => {
  for (const [tag, sample] of Object.entries(SAMPLES)) {
    test(`<${tag}>`, () => {
      const record = shapeRecord(entry(tag, sample.props, sample.children), "page:1");
      const props = { ...(record.props as Record<string, unknown>) };
      delete props._jsxSrc;
      expect(Object.keys(props).sort(), `${tag} prop keys`).toEqual(Object.keys(sample.validator).sort());
      for (const [key, value] of Object.entries(props)) {
        const validator = sample.validator[key] as { validate?: (v: unknown) => unknown } | undefined;
        expect(validator?.validate, `${tag}.${key} validator`).toBeTypeOf("function");
        expect(() => validator!.validate!(value), `${tag}.${key} = ${JSON.stringify(value)}`).not.toThrow();
      }
    });
  }

  test("image crop and video time survive JSX → shape", () => {
    const image = shapeRecord(entry("image", SAMPLES.image!.props), "page:1");
    expect(image.props.crop).toEqual(crop);
    expect(image.props.flipX).toBe(true);
    const video = shapeRecord(entry("video", SAMPLES.video!.props), "page:1");
    expect(video.props.time).toBe(3);
    expect(video.props.autoplay).toBe(true);
  });

  test("geo flipX/flipY/richText are read from JSX", () => {
    const geo = shapeRecord(entry("rect", { flipX: true, flipY: false, richText: rich }), "page:1");
    expect(geo.props.flipX).toBe(true);
    expect(geo.props.flipY).toBe(false);
    expect(geo.props.richText).toEqual(rich);
  });

  test("every sample value is carried verbatim, not silently defaulted", () => {
    // A key could be present and still be ignored; compare the values.
    for (const [tag, sample] of Object.entries(SAMPLES)) {
      const record = shapeRecord(entry(tag, sample.props), "page:1");
      const props = record.props as Record<string, unknown>;
      for (const [key, expected] of Object.entries(sample.props)) {
        expect(props[key], `${tag}.${key}`).toEqual(expected);
      }
    }
  });

  test("draw scaleX/scaleY are always written so returning to 1 is a change", () => {
    const record = shapeRecord(entry("draw", { segments: [{ type: "free", points: [{ x: 1, y: 1, z: 0.5 }] }] }), "page:1");
    const patch = shapeToPatchProps({ ...record, type: "draw" } as unknown as TLShape);
    expect(patch.scaleX).toBe(1);
    expect(patch.scaleY).toBe(1);
    const flipped = shapeToPatchProps({ ...record, type: "draw", props: { ...record.props, scaleX: -1 } } as unknown as TLShape);
    expect(flipped.scaleX).toBe(-1);
  });

  test("a draw's scaleX/scaleY are read from JSX and not baked into the points", () => {
    const record = shapeRecord(entry("draw", { segments: [{ type: "free", points: [{ x: 10, y: 10, z: 0.5 }] }], scaleX: 2, scaleY: 3 }), "page:1");
    expect(record.props.scaleX).toBe(2);
    expect(record.props.scaleY).toBe(3);
    const patch = shapeToPatchProps({ ...record, type: "draw" } as unknown as TLShape);
    expect(patch.scaleX).toBe(2);
    expect(patch.scaleY).toBe(3);
    // The written point is in the shape's own space, so the next reconcile
    // would not scale it again.
    expect(JSON.parse(String(patch.segments))[0].points[0]).toEqual({ x: 10, y: 10, z: 0.5 });
  });


  test("line accepts tldraw's index-keyed point record directly", () => {
    const record = shapeRecord(entry("line", SAMPLES.line!.props), "page:1");
    expect(record.props.points).toEqual(SAMPLES.line!.props.points);
  });
});

describe("arrow terminal Option A", () => {
  test("bare refs and binding props are captured", () => {
    const record = shapeRecord(entry("arrow", {
      start: { to: "boxA", normalizedAnchor: { x: 0.25, y: 0.75 }, isExact: true, isPrecise: true, snap: "center" },
      end: { x: 12, y: 8 },
    }), "page:1");
    expect(record._arrowTerminals?.start).toMatchObject({
      target: "boxA",
      binding: { normalizedAnchor: { x: 0.25, y: 0.75 }, isExact: true, isPrecise: true, snap: "center" },
    });
    expect(record._arrowTerminals?.end?.point).toEqual({ x: 12, y: 8 });
  });

  test("a bare identifier recorded by the transform resolves as a ref", () => {
    const record = shapeRecord(entry("arrow", {
      "data-solidraw-start-ref": "boxB",
      "data-solidraw-end-ref": "boxC",
    }), "page:1");
    expect(record._arrowTerminals?.start?.target).toBe("boxB");
    expect(record._arrowTerminals?.end?.target).toBe("boxC");
  });

  test("a live ref node in a terminal does not make the signature circular", () => {
    const child = node("rect", { "data-solidraw-id": "1", "data-solidraw-file": "a.tsx" });
    const arrow = node("arrow", { start: { to: child }, end: { x: 1, y: 1 } });
    child.parent = arrow;
    const e: PlanEntry = { key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0, node: arrow };
    expect(() => signature(e)).not.toThrow();
    expect(signature(e)).toContain("@ref:a.tsx#1");
  });
});

describe("canvas writeback keeps newly wired props", () => {
  test("a straight draw segment keeps its two endpoints, not interpolated points", () => {
    const path = b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: 200, y: 0, z: 0.5 }]);
    const record = shapeRecord(entry("draw", { segments: [{ type: "straight", path }] }), "page:1");
    const patch = shapeToPatchProps({ ...record, type: "draw" } as unknown as TLShape);
    expect(JSON.parse(String(patch.segments))[0].points).toHaveLength(2);
  });

  test("clearing an image crop removes the attribute instead of leaving the old one", () => {
    const withCrop = shapeToPatchProps(asShape("image", SAMPLES.image!.props));
    expect(withCrop.crop).toBe(JSON.stringify(crop));
    const cleared = shapeToPatchProps(asShape("image", { ...SAMPLES.image!.props, crop: null }));
    expect(cleared.crop).toBe("@remove:");
  });
  const asShape = (tag: string, props: Record<string, unknown>) =>
    { const record = shapeRecord(entry(tag, props), "page:1"); return { ...record, type: record.type } as unknown as TLShape; };

  test("geo flipX/flipY are written back", () => {
    const patch = shapeToPatchProps(asShape("rect", { flipX: true, flipY: false }));
    expect(patch.flipX).toBe(true);
    expect(patch.flipY).toBe(false);
  });

  test("note fontSizeAdjustment is written back but a null stays absent", () => {
    expect(shapeToPatchProps(asShape("note", { fontSizeAdjustment: 0.5 })).fontSizeAdjustment).toBe(0.5);
    expect(shapeToPatchProps(asShape("note", {})).fontSizeAdjustment).toBeUndefined();
  });

  test("arrow elbowMidPoint is written back", () => {
    expect(shapeToPatchProps(asShape("arrow", { elbowMidPoint: 0.25 })).elbowMidPoint).toBe(0.25);
  });

  test("image crop/flipX/flipY/playing are written back", () => {
    const patch = shapeToPatchProps(asShape("image", SAMPLES.image!.props));
    expect(JSON.parse(String(patch.crop))).toEqual(crop);
    expect(patch.flipX).toBe(true);
    expect(patch.flipY).toBe(true);
    expect(patch.playing).toBe(true);
  });

  test("video time is written back", () => {
    expect(shapeToPatchProps(asShape("video", SAMPLES.video!.props)).time).toBe(3);
  });
});

describe("arrow binding props round-trip to source", () => {
  const shape = {
    id: "shape:a",
    type: "arrow",
    props: { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } },
  } as unknown as TLShape;
  const editor = (binding: Record<string, unknown> | null) => ({
    getBindingsFromShape: () => binding ? [{
      id: "binding:a", fromId: "shape:a", toId: "shape:b", type: "arrow",
      props: { terminal: "start", ...binding },
    }] : [],
    getShape: () => ({ meta: { solidrawRef: "boxA" } }),
  }) as unknown as Editor;

  test("all-default binding props emit a bare ref", () => {
    const patch = shapeToPatchProps(shape, editor({ normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" }));
    expect(patch.start).toBe("@ref:boxA");
  });

  test("non-default binding props emit an object terminal", () => {
    const patch = shapeToPatchProps(shape, editor({ normalizedAnchor: { x: 0.25, y: 0.5 }, isExact: true, isPrecise: true, snap: "edge" }));
    expect(patch.start).toBe("@bind:" + JSON.stringify({
      to: "boxA",
      normalizedAnchor: { x: 0.25, y: 0.5 },
      isExact: true,
      isPrecise: true,
      snap: "edge",
    }));
  });
});

describe("signature and terminal edge cases", () => {
  test("a ref node nested in an array still hashes without a cycle", () => {
    const child = node("rect", { "data-solidraw-id": "2", "data-solidraw-file": "a.tsx" });
    const parent = node("group", { refs: [child] });
    child.parent = parent;
    const e: PlanEntry = { key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0, node: parent };
    expect(signature(e)).toContain("\"refs\":[\"@ref:a.tsx#2\"]");
  });
});

describe("arrowTerminalSpec precedence", () => {
  test("a point wins over nothing, and an object with `to` is a binding", () => {
    expect(arrowTerminalSpec({ x: 1, y: 2 }, undefined)).toEqual({ point: { x: 1, y: 2 } });
    expect(arrowTerminalSpec({ to: "box", isPrecise: true }, undefined)).toMatchObject({
      target: "box",
      binding: { isPrecise: true },
    });
  });

  test("an undefined terminal falls back to the transform's recorded ref name", () => {
    expect(arrowTerminalSpec(undefined, "boxA").target).toBe("boxA");
    expect(arrowTerminalSpec(null, "boxB").target).toBe("boxB");
  });

  test("`to` wins over a point-shaped object, and an unknown snap is dropped", () => {
    expect(arrowTerminalSpec({ to: "box", x: 1, y: 2 }, "ignored").target).toBe("box");
    expect(arrowTerminalSpec({ to: "box", snap: "nonsense" }, undefined).binding).toEqual({});
  });

  test("a live ref node is used directly", () => {
    const target = node("rect", { "data-solidraw-id": "3" });
    expect(arrowTerminalSpec(target, undefined)).toEqual({ target });
  });
});

describe("plain labels keep tldraw's canonical rich text", () => {
  const canonical = {
    type: "doc",
    attrs: { dir: "auto" },
    content: [{ type: "paragraph", attrs: { dir: "auto" }, content: [{ type: "text", attrs: { dir: "auto" }, text: "Queued label" }] }],
  };
  test("an unchanged plain label reuses the previous doc, so geo does not re-measure", () => {
    const prev = { type: "geo", props: { richText: canonical, w: 62, h: 62, growY: 180 } } as unknown as TLShape;
    const record = shapeRecord(entry("rect", { w: 62, h: 62, growY: 180 }, [text("Queued label")]), "page:1", prev);
    expect(record.props.richText).toBe(canonical);
  });

  test("a changed plain label produces the new text", () => {
    const prev = { type: "geo", props: { richText: canonical } } as unknown as TLShape;
    const record = shapeRecord(entry("rect", {}, [text("New label")]), "page:1", prev);
    expect(plainText(record.props.richText)).toBe("New label");
  });

  test("a render with no label text keeps the canvas label (a stale revision must not erase it)", () => {
    const prev = { type: "geo", props: { richText: canonical } } as unknown as TLShape;
    expect(shapeRecord(entry("rect", {}, []), "page:1", prev).props.richText).toBe(canonical);
  });

  test("an empty canvas label stays empty, so clearing on the canvas works", () => {
    const empty = { type: "doc", content: [{ type: "paragraph" }] };
    const prev = { type: "geo", props: { richText: empty } } as unknown as TLShape;
    expect(plainText(shapeRecord(entry("rect", {}, []), "page:1", prev).props.richText)).toBe("");
    expect(plainText(shapeRecord(entry("note", {}, []), "page:1", prev).props.richText)).toBe("");
    expect(plainText(shapeRecord(entry("arrow", {}, []), "page:1", prev).props.richText)).toBe("");
  });

  test("an explicit richText prop clears the label from source", () => {
    const prev = { type: "geo", props: { richText: canonical } } as unknown as TLShape;
    const doc = { type: "doc", content: [{ type: "paragraph" }] };
    expect(plainText(shapeRecord(entry("rect", { richText: doc }, []), "page:1", prev).props.richText)).toBe("");
  });

  test("a marked previous label is not reused as a plain one", () => {
    const marked = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Queued label", marks: [{ type: "bold" }] }] }],
    };
    const prev = { type: "geo", props: { richText: marked } } as unknown as TLShape;
    const record = shapeRecord(entry("rect", {}, [text("Queued label")]), "page:1", prev);
    expect(JSON.stringify(record.props.richText)).not.toContain('"marks"');
  });
});

describe("arrow terminal encoding normalizes defaults", () => {
  test("a default-only binding collapses to a bare ref", () => {
    const value = "@bind:" + JSON.stringify({ to: "boxA", normalizedAnchor: { x: 0.5, y: 0.5 }, isExact: false, isPrecise: false, snap: "none" });
    expect(arrowTerminalExpression(value)).toEqual({ expr: "{boxA}", refName: "boxA" });
  });

  test("non-default fields only are written, with the anchor rounded", () => {
    const value = "@bind:" + JSON.stringify({ to: "boxA", normalizedAnchor: { x: 0.3127456, y: 0.5 }, isExact: false, isPrecise: true, snap: "none" });
    expect(arrowTerminalExpression(value)?.expr).toBe("{{ to: boxA, normalizedAnchor: { x: 0.31, y: 0.5 }, isPrecise: true }}");
  });
});

describe("rich text comparison", () => {
  test("dir-only attrs are ignored but span/paragraph structure is not", async () => {
    const { sameRichTextContent, isPlainRichText } = await import("../src/shared/rich-text.ts");
    const canonical = { type: "doc", attrs: { dir: "auto" }, content: [{ type: "paragraph", attrs: { dir: "auto" }, content: [{ type: "text", attrs: { dir: "auto" }, text: "Hello Bob" }] }] };
    const plain = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello Bob" }] }] };
    expect(sameRichTextContent(canonical, plain)).toBe(true);
    const twoSpans = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "text", text: "Bob" }] }] };
    const twoBlocks = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello " }] }, { type: "paragraph", content: [{ type: "text", text: "Bob" }] }] };
    expect(sameRichTextContent(twoSpans, twoBlocks)).toBe(false);
    expect(isPlainRichText(canonical)).toBe(true);
  });
});
