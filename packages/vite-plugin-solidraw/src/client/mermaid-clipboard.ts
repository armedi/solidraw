import {
  AssetRecordType,
  FileHelpers,
  defaultHandleExternalTldrawContent,
  getHashForString,
  type Editor,
  type TLAsset,
  type TLContent,
  type TLImageAsset,
  type TLImageShape,
  type TLShape,
} from "tldraw";
import type { MermaidShape } from "vite-plugin-solidraw/renderer";

/**
 * Copied diagrams become native tldraw image shapes, so stock tldraw editors can
 * paste them; solidraw turns them back into live diagrams on paste. Only the
 * clipboard payload changes — the canvas and the source stay untouched.
 *
 * Known limitation: remote images inside diagrams (Pele `images: true`) stay
 * blank, because an SVG shown through `<img>` cannot load external resources;
 * they are deliberately not inlined.
 */
export function installMermaidClipboard(editor: Editor): void {
  const resolve = editor.resolveAssetsInContent.bind(editor);
  editor.resolveAssetsInContent = async (content) => {
    const resolved = await resolve(content);
    return resolved && mermaidToImages(editor, resolved);
  };
  editor.registerExternalContentHandler("tldraw", ({ content, point }) =>
    defaultHandleExternalTldrawContent(editor, { point, content: imagesToMermaid(content) }));
}

async function mermaidToImages(editor: Editor, content: TLContent): Promise<TLContent> {
  const shapes: TLShape[] = [];
  const assets: TLAsset[] = [];
  let sawMermaid = false;
  for (const shape of content.shapes) {
    if (shape.type !== "solidraw-mermaid") {
      shapes.push(shape);
      continue;
    }
    sawMermaid = true;
    const mermaid = shape as MermaidShape;
    const exported = await editor.getSvgString([mermaid.id], { padding: 0, background: false });
    if (!exported) {
      shapes.push(shape);
      continue;
    }
    const { w, h } = mermaid.props;
    const svg = unplacedSvg(exported.svg, w, h);
    const src = await FileHelpers.blobToDataUrl(new Blob([svg], { type: "image/svg+xml" }));
    const asset = AssetRecordType.create({
      id: AssetRecordType.createId(getHashForString(svg)),
      type: "image",
      props: { name: "mermaid-diagram.svg", src, w, h, mimeType: "image/svg+xml", isAnimated: false },
      meta: {},
    }) as TLImageAsset;
    if (![...content.assets, ...assets].some((a) => a.id === asset.id)) assets.push(asset);
    const image: TLImageShape = {
      ...mermaid,
      type: "image",
      props: {
        ...(editor.getShapeUtil("image").getDefaultProps() as TLImageShape["props"]),
        w,
        h,
        assetId: asset.id,
      },
      meta: { solidrawMermaid: { source: mermaid.props.source, css: typeof mermaid.props.css === "string" ? mermaid.props.css : "" } },
    };
    shapes.push(image);
  }
  if (!sawMermaid) return content;
  return { ...content, shapes, assets: [...content.assets, ...assets] };
}

/**
 * tldraw's export wraps the shape in a top-level `<g>` carrying its page
 * transform (position and rotation), opacity and frame clip, and sizes the root
 * viewBox to the rotated page bounds. The image shape applies those itself, so
 * the picture must be the unrotated, unclipped diagram at its own size.
 */
function unplacedSvg(svg: string, w: number, h: number): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  root.setAttribute("viewBox", `0 0 ${w} ${h}`);
  root.setAttribute("width", String(w));
  root.setAttribute("height", String(h));
  for (const g of Array.from(root.children)) {
    if (g.tagName !== "g") continue;
    g.removeAttribute("transform");
    g.removeAttribute("opacity");
    g.removeAttribute("clip-path");
  }
  return new XMLSerializer().serializeToString(root);
}

export function imagesToMermaid(content: TLContent): TLContent {
  const restoredAssetIds = new Set<string>();
  let changed = false;
  const shapes = content.shapes.map((shape): TLShape => {
    // A raw live record from an older clipboard (export failed) predates `css`.
    if (shape.type === "solidraw-mermaid") {
      const live = shape as MermaidShape;
      if (typeof live.props.css === "string") return shape;
      changed = true;
      return { ...live, props: { ...live.props, css: "" } } as TLShape;
    }
    if (shape.type !== "image") return shape;
    const marker = (shape.meta as { solidrawMermaid?: unknown }).solidrawMermaid;
    if (!marker || typeof marker !== "object") return shape;
    const source = (marker as { source?: unknown }).source;
    if (typeof source !== "string") return shape;
    const css = (marker as { css?: unknown }).css;
    const image = shape as TLImageShape;
    if (image.props.assetId) restoredAssetIds.add(image.props.assetId);
    changed = true;
    return {
      id: image.id,
      typeName: image.typeName,
      parentId: image.parentId,
      index: image.index,
      x: image.x,
      y: image.y,
      rotation: image.rotation,
      isLocked: image.isLocked,
      opacity: image.opacity,
      type: "solidraw-mermaid",
      props: { source, css: typeof css === "string" ? css : "", w: image.props.w, h: image.props.h, fontReady: false },
      meta: {},
    } as TLShape;
  });
  if (!changed) return content;
  const keptAssetIds = new Set<string>();
  for (const shape of shapes) {
    if ("assetId" in shape.props && shape.props.assetId) keptAssetIds.add(shape.props.assetId as string);
  }
  return {
    ...content,
    shapes,
    assets: content.assets.filter((asset) => !restoredAssetIds.has(asset.id) || keptAssetIds.has(asset.id)),
  };
}
