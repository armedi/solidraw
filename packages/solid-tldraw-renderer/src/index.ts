/**
 * The Solid → tldraw runtime. The `solid` Vite plugin points the compiled
 * scene's helper imports here (`moduleName: "@solidraw/renderer"`), and the
 * React chrome imports the same package.
 */
import { createRenderer } from "solid-js/universal";
import { toRichText, type Editor, type TLShape, type TLShapeId } from "tldraw";

export type SolidrawSourceMeta = {
  file: string;
  line: number;
  column: number;
  id: string;
};

export type SolidrawNode = {
  type: string;
  props: Record<string, unknown>;
  children: SolidrawNode[];
  parent: SolidrawNode | null;
  shapeId?: TLShapeId;
  textChild?: SolidrawNode;
};

let editorRef: Editor | null = null;

export function setEditor(editor: Editor) {
  editorRef = editor;
}

export function getEditor() {
  return editorRef;
}

function parseSource(raw: unknown): SolidrawSourceMeta | undefined {
  if (typeof raw !== "string") return undefined;
  const parts = raw.split(":");
  if (parts.length < 3) return undefined;
  const column = Number(parts.pop());
  const line = Number(parts.pop());
  const file = parts.join(":");
  if (!file || Number.isNaN(line) || Number.isNaN(column)) return undefined;
  return { file, line, column, id: raw };
}

function shapeTypeForElement(type: string): string | null {
  switch (type.toLowerCase()) {
    case "rect":
      return "solidraw-rect";
    case "text":
      return "text";
    case "frame":
      return "frame";
    default:
      return null;
  }
}

function runBatch(fn: () => void) {
  if (!editorRef) return;
  editorRef.run(fn);
}

function createShapeForNode(node: SolidrawNode, parentId: TLShapeId) {
  if (!editorRef) return;
  const tldType = shapeTypeForElement(node.type);
  if (!tldType) return;

  const source = parseSource(node.props["data-solidraw-source"]);
  const x = Number(node.props.x ?? 0);
  const y = Number(node.props.y ?? 0);
  const w = Number(node.props.w ?? node.props.width ?? 120);
  const h = Number(node.props.h ?? node.props.height ?? 80);

  runBatch(() => {
    const id = (`shape:solidraw-${crypto.randomUUID()}`) as TLShapeId;
    const base = {
      id,
      type: tldType as TLShape["type"],
      parentId,
      x,
      y,
      meta: {
        solidrawSource: source?.id ?? "",
        solidrawFile: source?.file ?? "",
        solidrawLine: source?.line ?? 0,
        solidrawColumn: source?.column ?? 0,
        solidrawTag: node.type.toLowerCase(),
        solidrawName: String(node.props.name ?? node.props.text ?? ""),
      },
    };

    const rotation = Number(node.props.rotation ?? 0) * (Math.PI / 180);

    if (tldType === "solidraw-rect") {
      const color = String(node.props.color ?? "blue");
      const fill = String(node.props.fill ?? "semi");
      const r = Number(node.props.r ?? 0);
      editorRef!.createShape({
        ...base,
        rotation,
        meta: {
          ...base.meta,
          solidrawRadius: r,
        },
        props: {
          w,
          h,
          r,
          dash: String(node.props.dash ?? node.props.stroke ?? "draw"),
          color,
          fill,
        },
      });
    } else if (tldType === "text") {
      const label = String(node.props.text ?? node.textChild?.props?.text ?? "Text");
      const size = String(node.props.fontSize ?? node.props.size ?? "m");
      editorRef!.createShape({
        ...base,
        rotation,
        props: {
          richText: toRichText(label),
          color: String(node.props.color ?? "blue"),
          size,
          font: "draw",
          textAlign: "start",
          w: 200,
          autoSize: true,
          scale: 1,
        },
      });
    } else if (tldType === "frame") {
      editorRef!.createShape({
        ...base,
        rotation,
        props: {
          w: w || 400,
          h: h || 300,
          name: String(node.props.name ?? "Frame"),
          color: "black",
        },
      });
    }
    node.shapeId = id;
  });
}

function updateShapeForNode(node: SolidrawNode) {
  if (!editorRef || !node.shapeId) return;
  const shape = editorRef.getShape(node.shapeId);
  if (!shape) return;

  const x = Number(node.props.x ?? shape.x);
  const y = Number(node.props.y ?? shape.y);
  const w = Number(node.props.w ?? node.props.width ?? (shape.props as { w?: number }).w ?? 120);
  const h = Number(node.props.h ?? node.props.height ?? (shape.props as { h?: number }).h ?? 80);
  const rotation = Number(node.props.rotation ?? 0) * (Math.PI / 180);

  runBatch(() => {
    if (shape.type === "solidraw-rect") {
      const r = Number(node.props.r ?? shape.meta?.solidrawRadius ?? (shape.props as { r?: number }).r ?? 0);
      editorRef!.updateShape({
        id: node.shapeId!,
        type: "solidraw-rect",
        x,
        y,
        rotation,
        meta: {
          ...shape.meta,
          solidrawSource: String(node.props["data-solidraw-source"] ?? shape.meta?.solidrawSource ?? ""),
          solidrawTag: node.type.toLowerCase(),
          solidrawRadius: r,
        },
        props: {
          ...(shape.props as object),
          w,
          h,
          r,
          color: String(node.props.color ?? (shape.props as { color?: string }).color ?? "blue"),
          fill: String(node.props.fill ?? (shape.props as { fill?: string }).fill ?? "semi"),
          dash: String(node.props.dash ?? node.props.stroke ?? (shape.props as { dash?: string }).dash ?? "draw"),
        },
      });
    } else if (shape.type === "frame") {
      editorRef!.updateShape({
        id: node.shapeId!,
        type: "frame",
        x,
        y,
        rotation,
        meta: {
          ...shape.meta,
          solidrawName: String(node.props.name ?? shape.meta?.solidrawName ?? ""),
        },
        props: {
          ...(shape.props as object),
          w,
          h,
          name: String(node.props.name ?? (shape.props as { name?: string }).name ?? "Frame"),
        },
      });
    } else if (shape.type === "text") {
      const label = String(node.props.text ?? "");
      editorRef!.updateShape({
        id: node.shapeId!,
        type: "text",
        x,
        y,
        rotation,
        props: {
          ...(shape.props as object),
          richText: toRichText(label),
          size: String(node.props.fontSize ?? node.props.size ?? (shape.props as { size?: string }).size ?? "m"),
        },
      });
    }
  });
}

function removeShapeForNode(node: SolidrawNode) {
  if (!editorRef || !node.shapeId) return;
  runBatch(() => editorRef!.deleteShapes([node.shapeId!]));
  node.shapeId = undefined;
}

const runtime = createRenderer<SolidrawNode>({
  // The universal runtime's own `RendererOptions` declares `createElement(tag)`,
  // but the compiled Solid JSX calls it as `createElement(tag, props)` (the same
  // shape as `solid-js/web`), so `props` stays accepted as an optional second arg.
  createElement(type: string, props?: Record<string, unknown>) {
    return {
      type: String(type),
      props: { ...props },
      children: [],
      parent: null,
    };
  },
  createTextNode(value: string) {
    return { type: "#text", props: { text: value }, children: [], parent: null };
  },
  replaceText(textNode: SolidrawNode, value: string) {
    textNode.props.text = value;
    if (textNode.parent) updateShapeForNode(textNode.parent);
  },
  setProperty(node: SolidrawNode, name: string, value: unknown) {
    if (name === "children" || name === "ref") return;
    node.props[name] = value;
    if (node.shapeId) updateShapeForNode(node);
  },
  insertNode(parent: SolidrawNode, node: SolidrawNode, anchor?: SolidrawNode) {
    node.parent = parent;
    if (node.type === "#text" && parent.type.toLowerCase() === "text") {
      parent.textChild = node;
      parent.props.text = node.props.text;
    }
    const idx = anchor ? parent.children.indexOf(anchor) : -1;
    if (idx >= 0) parent.children.splice(idx, 0, node);
    else parent.children.push(node);
  },
  isTextNode(node: SolidrawNode) {
    return node.type === "#text";
  },
  removeNode(_parent: SolidrawNode, node: SolidrawNode) {
    removeShapeForNode(node);
  },
  getParentNode(node: SolidrawNode): SolidrawNode | undefined {
    return node.parent ?? undefined;
  },
  getFirstChild(node: SolidrawNode): SolidrawNode | undefined {
    return node.children[0];
  },
  getNextSibling(node: SolidrawNode): SolidrawNode | undefined {
    if (!node.parent) return undefined;
    const i = node.parent.children.indexOf(node);
    return node.parent.children[i + 1];
  },
});

export const {
  render,
  createComponent,
  createElement,
  createTextNode,
  insertNode,
  setProp,
  insert,
  spread,
  mergeProps,
  effect,
  memo,
  use,
} = runtime;

function syncNodeShapes(node: SolidrawNode, parentShapeId: TLShapeId) {
  if (!editorRef) return;
  if (shapeTypeForElement(node.type) && !node.shapeId) {
    createShapeForNode(node, parentShapeId);
  }
  const nextParent = (node.shapeId ?? parentShapeId) as TLShapeId;
  for (const child of node.children) syncNodeShapes(child, nextParent);
}

export function renderSolidApp(component: () => unknown) {
  const container: SolidrawNode = {
    type: "container",
    props: {},
    children: [],
    parent: null,
  };
  // The universal runtime builds `SolidrawNode`s at runtime, while a Solid scene
  // is typed as returning `JSX.Element`; bridge the two opaque types here.
  render(component as () => SolidrawNode, container);
  if (editorRef) {
    const pageId = editorRef.getCurrentPageId() as unknown as TLShapeId;
    for (const child of container.children) syncNodeShapes(child, pageId);
  }
  return container;
}
