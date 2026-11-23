/**
 * `window.__solidrawExport` — the browser side of `solidraw export`.
 *
 * A CLI drives a headless browser against the export page. Everything that
 * needs the live tldraw editor lives here: the element inventory, scene
 * readiness, and tldraw's own image pipeline. Nothing here writes to the
 * project; the tldraw store stays writable and in-memory.
 */
import type { Editor, TLAsset, TLAssetId, TLFontFace, TLImageExportOptions, TLShape, TLShapeId } from "tldraw";
import { getMermaidRenderState, onReconcile, type MermaidShape } from "vite-plugin-solidraw/renderer";

export type ExportElement = {
  /** `meta.solidrawKey` ("file#structuralId"), unique per page. */
  key: string;
  /** `meta.solidrawElementId`, null when the element has no public id. */
  elementId: string | null;
  /** Nearest ancestor shape's key, null when the parent is the page. */
  parentKey: string | null;
  /** Parent is the tldraw page. */
  topLevel: boolean;
  /** tldraw shape type. */
  type: string;
};

/** Page z-order, depth-first, parents before children. */
export type ExportInventory = { elements: ExportElement[] };

export type ExportImageOptions = {
  format: "png" | "svg";
  /** false = transparent. */
  background: boolean;
  darkMode: boolean;
  /**
   * Padding around the selection. tldraw's own rules are kept: a lone frame
   * clips to the frame's bounds with no padding and no frame label; every
   * other selection is padded.
   */
  padding: number;
  /** PNG pixel multiplier; ignored for SVG. */
  scale: number;
};

export type ExportImage = {
  /** Base64 bytes; serialized to the CLI, never logged. */
  base64: string;
  /** PNG: the encoded raster's pixel size. SVG: the root svg size. */
  width: number;
  height: number;
};

export type SolidrawExportBridge = {
  ready(): Promise<ExportInventory>;
  exportImage(keys: string[], options: ExportImageOptions): Promise<ExportImage>;
};

/** Overall cap for one settle pass, covering fonts, Mermaid layout and media. */
export const EXPORT_SETTLE_TIMEOUT_MS = 30_000;
/** A renderer batch restarts this quiet window; batches are microtask-driven. */
const QUIET_WINDOW_MS = 150;
const POLL_MS = 20;

type ExportWindow = { __solidrawExport?: SolidrawExportBridge };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function keyOf(shape: TLShape): string | null {
  const key = shape.meta?.solidrawKey;
  return typeof key === "string" && key ? key : null;
}

/** Public ids are optional: another task writes them to meta. */
function elementIdOf(shape: TLShape): string | null {
  const id = (shape.meta as Record<string, unknown> | undefined)?.solidrawElementId;
  return typeof id === "string" && id ? id : null;
}

/**
 * Page z-order, depth-first with parents before children. tldraw's own sorted
 * page shapes already have exactly that shape (top-level indices, descendants
 * inlined), so shapes without a SoliDraw key are skipped without disturbing it.
 */
export function collectInventory(editor: Editor): ExportInventory {
  const pageId: string = editor.getCurrentPageId();
  const keys = new Map<TLShapeId, string>();
  for (const shape of editor.getCurrentPageShapes()) {
    const key = keyOf(shape);
    if (key) keys.set(shape.id, key);
  }

  const nearestParentKey = (shape: TLShape): string | null => {
    let parentId: string | null = shape.parentId;
    for (let hops = 0; parentId && parentId !== pageId && hops < 1000; hops++) {
      const key = keys.get(parentId as TLShapeId);
      if (key) return key;
      parentId = editor.getShape(parentId as TLShapeId)?.parentId ?? null;
    }
    return null;
  };

  const elements: ExportElement[] = [];
  for (const shape of editor.getCurrentPageShapesSorted()) {
    const key = keyOf(shape);
    if (!key) continue;
    elements.push({
      key,
      elementId: elementIdOf(shape),
      parentKey: nearestParentKey(shape),
      topLevel: shape.parentId === pageId,
      type: shape.type,
    });
  }
  return { elements };
}

function faceKey(face: TLFontFace): string {
  return `${face.family}\u0000${face.style ?? "normal"}\u0000${face.weight ?? "normal"}`;
}

/**
 * Readiness. No fixed sleep decides readiness: the renderer's own reconcile
 * events feed a quiet window, and every wait polls an observable state until a
 * single overall deadline. A scene with an interval-driven component has quiet
 * gaps between ticks, so it never blocks `ready()`.
 */
function createSettler(editor: Editor, page: string) {
  let lastActivity = performance.now();
  onReconcile(() => {
    lastActivity = performance.now();
  });

  const now = () => performance.now();
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));

  async function quiet(deadline: number) {
    while (now() - lastActivity < QUIET_WINDOW_MS) {
      if (now() > deadline) {
        throw new Error(`page ${page}: renderer batches did not settle within ${EXPORT_SETTLE_TIMEOUT_MS}ms`);
      }
      await tick();
    }
  }

  async function waitForFonts(deadline: number) {
    const faces = new Map<string, TLFontFace>();
    for (const shape of editor.getCurrentPageShapes()) {
      for (const face of editor.fonts.getShapeFontFaces(shape)) faces.set(faceKey(face), face);
    }
    // Starts every load; the FontFace objects land in document.fonts and settle
    // to "loaded" or "error" there, so we poll document.fonts instead of
    // awaiting a promise that a never-completing font would leave pending.
    void editor.fonts.loadRequiredFontsForCurrentPage().catch(() => undefined);
    let fontsSettled = false;
    void document.fonts.ready.then(() => {
      fontsSettled = true;
    });
    for (;;) {
      const missing = [...faces.values()].filter((face) => !fontLoaded(face));
      if (missing.length === 0 && fontsSettled) return;
      if (now() > deadline) {
        const list = missing.map((face) => `${face.family} ${face.style ?? "normal"} ${face.weight ?? "normal"}`).join(", ");
        throw new Error(
          `page ${page}: fonts did not load within ${EXPORT_SETTLE_TIMEOUT_MS}ms${list ? ` (${list})` : ""}`,
        );
      }
      await tick();
    }
  }

  async function waitForMermaid(deadline: number) {
    for (;;) {
      const diagrams = editor.getCurrentPageShapes().filter((shape) => shape.type === "solidraw-mermaid") as MermaidShape[];
      if (diagrams.every((diagram) => diagram.props.fontReady)) {
        // Force the layout now. An invalid source is ready too: it exports the
        // same error text the canvas shows.
        for (const diagram of diagrams) getMermaidRenderState(diagram);
        return;
      }
      if (now() > deadline) {
        const pending = diagrams.filter((diagram) => !diagram.props.fontReady).length;
        throw new Error(
          `page ${page}: ${pending} Mermaid diagram(s) did not get their font within ${EXPORT_SETTLE_TIMEOUT_MS}ms`,
        );
      }
      await tick();
    }
  }

  async function waitForAssets(deadline: number) {
    const assetIds = new Set<TLAssetId>();
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== "image" && shape.type !== "video") continue;
      const assetId = (shape.props as { assetId?: unknown }).assetId;
      if (typeof assetId === "string" && assetId) assetIds.add(assetId as TLAssetId);
    }
    // The asset records the scene created, not DOM <img>: culled shapes have no
    // image element but still must be exportable.
    const assets: TLAsset[] = [];
    for (const id of assetIds) {
      let asset = editor.getAsset(id);
      while (!asset) {
        if (now() > deadline) {
          throw new Error(`page ${page}: media asset ${id} was not registered within ${EXPORT_SETTLE_TIMEOUT_MS}ms`);
        }
        await tick();
        asset = editor.getAsset(id);
      }
      assets.push(asset);
    }
    await Promise.all(
      assets
        .filter((asset) => asset.type === "image")
        .map((asset) => decodeImage(String((asset.props as { src?: unknown }).src ?? ""), page, deadline)),
    );
  }

  async function settle(): Promise<void> {
    const deadline = now() + EXPORT_SETTLE_TIMEOUT_MS;
    await quiet(deadline);
    await waitForFonts(deadline);
    await waitForMermaid(deadline);
    await waitForAssets(deadline);
    // Batches that landed during the font/media waits must settle too.
    await quiet(deadline);
  }

  return { settle };
}

function fontLoaded(face: TLFontFace): boolean {
  const style = face.style ?? "normal";
  const weight = face.weight ?? "normal";
  for (const font of document.fonts) {
    if (font.family === face.family && font.style === style && font.weight === weight && font.status === "loaded") {
      return true;
    }
  }
  return false;
}

function decodeImage(src: string, page: string, deadline: number): Promise<void> {
  if (!src) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const image = new Image();
    const cleanup = () => {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`page ${page}: image ${src} did not decode within ${EXPORT_SETTLE_TIMEOUT_MS}ms`));
    }, Math.max(0, deadline - performance.now()));
    image.onload = () => {
      cleanup();
      resolve();
    };
    // A broken or unreachable image is part of the scene: exporting it yields
    // the same broken reference the canvas shows, so it counts as settled.
    image.onerror = () => {
      cleanup();
      resolve();
    };
    image.decoding = "async";
    image.crossOrigin = "anonymous";
    image.src = src;
  });
}

/**
 * Install the bridge as soon as the editor mounts. `ready()` waits for the
 * page's module import and scene mount, so a module that fails to import or a
 * component that throws rejects there with a message naming the page.
 */
export function installExportBridge(editor: Editor, page: string, mount: Promise<void>): void {
  let mountFailure: Error | null = null;
  const mountSettled = mount.then(
    () => undefined,
    (error: unknown) => {
      // mountExportScene already names the page; keep unknown failures useful.
      mountFailure = error instanceof Error ? error : new Error(`page ${page} failed to render: ${messageOf(error)}`);
    },
  );
  const settler = createSettler(editor, page);

  const ensureMounted = async () => {
    await mountSettled;
    if (mountFailure) throw mountFailure;
  };

  const bridge: SolidrawExportBridge = {
    async ready() {
      await ensureMounted();
      await settler.settle();
      return collectInventory(editor);
    },

    async exportImage(keys, options) {
      if (!Array.isArray(keys) || keys.length === 0) {
        throw new Error("exportImage needs at least one element key");
      }
      await ensureMounted();
      await settler.settle();

      const byKey = new Map<string, TLShapeId>();
      for (const shape of editor.getCurrentPageShapes()) {
        const key = keyOf(shape);
        if (key) byKey.set(key, shape.id);
      }
      const ids = keys.map((key) => {
        const id = byKey.get(key);
        if (!id) throw new Error(`scene changed: element ${key} is no longer on page ${page}`);
        return id;
      });

      const exportOptions: TLImageExportOptions = {
        format: options.format,
        background: options.background,
        darkMode: options.darkMode,
        padding: options.padding,
        scale: 1,
      };
      // PNG pixel size comes from pixelRatio; SVG keeps tldraw's pixels 1:1.
      if (options.format === "png") exportOptions.pixelRatio = options.scale;

      const result = await editor.toImage(ids, exportOptions);
      const bytes = new Uint8Array(await result.blob.arrayBuffer());
      let { width, height } = result;
      if (options.format === "png") {
        // toImage reports the SVG's size. The contract wants the encoded
        // raster's pixel size (pixelRatio and tldraw's clamping included).
        const bitmap = await createImageBitmap(result.blob);
        width = bitmap.width;
        height = bitmap.height;
        bitmap.close();
      }
      return { base64: toBase64(bytes), width, height };
    },
  };

  (window as unknown as ExportWindow).__solidrawExport = bridge;
}
