/**
 * `window.__solidrawExport` — the browser side of `solidraw export`.
 *
 * A CLI drives a headless browser against the export page. Everything that
 * needs the live tldraw editor lives here: the element inventory, scene
 * readiness, page swapping, and tldraw's own image pipeline. Nothing here
 * writes to the project; the tldraw store stays writable and in-memory.
 *
 * One tab can serve many pages: `loadPage` disposes the current Solid scene,
 * empties the tldraw page and mounts the next one in place. tldraw, React and
 * the Mermaid fonts stay mounted. Known, accepted limit: module-scope state of
 * an unchanged, cached page module persists across swaps (the same model as
 * the editor's HMR), and styles a page module injected stay in the document.
 */
import type { Box, Editor, TLAsset, TLAssetId, TLFontFace, TLImageExportOptions, TLShape, TLShapeId } from "tldraw";
import {
  getMermaidRenderState,
  hasPendingFlowLayout,
  hasPendingRendererBatch,
  mountScene,
  onReconcile,
  runFlowLayout,
  unmountScene,
  type MermaidShape,
} from "vite-plugin-solidraw/renderer";
import { pngSize } from "./png.ts";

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
  /** Inventory of the current page; empty on a surface with no page loaded. */
  ready(): Promise<ExportInventory>;
  /**
   * Swap the tab to `page` (a module path like `pages/welcome.tsx`) in place.
   * `query` is appended to the module URL verbatim (the daemon passes a
   * cache-busting `t=...`); an unchanged page re-imports the cached module.
   */
  loadPage(page: string, query?: string): Promise<ExportInventory>;
  exportImage(keys: string[], options: ExportImageOptions): Promise<ExportImage>;
};

/** Overall cap for one settle pass, covering fonts, Mermaid layout and media. */
export const EXPORT_SETTLE_TIMEOUT_MS = 30_000;
const POLL_MS = 20;
/** A frame is the natural end of a turn; the timer keeps a throttled tab moving. */
const FRAME_FALLBACK_MS = 100;
/** Reactive cascades can queue another batch; this bounds microtask draining. */
const MAX_FLUSH_ROUNDS = 10;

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

function faceLabel(face: TLFontFace): string {
  return `${face.family} ${face.style ?? "normal"} ${face.weight ?? "normal"}`;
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

/** Resolve on the next animation frame, or shortly after if the tab throttles frames. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      resolve();
    };
    const frame = requestAnimationFrame(finish);
    const timer = setTimeout(finish, FRAME_FALLBACK_MS);
  });
}

/**
 * Readiness. No fixed sleep decides readiness.
 *
 * Activity is a renderer reconcile/batch or any document change in the tldraw
 * store (Mermaid's `fontReady` update writes outside `onReconcile`). A pass is
 * one quiet turn (microtasks drained, no renderer batch pending, then a frame)
 * followed by the font, Mermaid and media checks against the shapes as they
 * are at that moment. The pass is complete only when the activity counter did
 * not move; otherwise it runs again. One deadline covers the whole settle, so
 * an interval-driven component that ticks every 500 ms still settles in the
 * quiet gap between ticks.
 */
function createSettler(editor: Editor, pageLabel: () => string) {
  let activity = 0;
  let settledAt: number | null = null;
  onReconcile(() => {
    activity += 1;
  });
  // One subscription for the bridge's lifetime, document records only: moving
  // the camera or hovering is session/presence noise, not scene content.
  editor.store.listen(
    () => {
      activity += 1;
    },
    { scope: "document", source: "all" },
  );

  const now = () => performance.now();
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, POLL_MS));
  const page = () => pageLabel();

  async function quietTurn(): Promise<void> {
    for (let round = 0; ; round++) {
      // Microtasks queued before us (a scheduled renderer batch flush) run
      // first; a flush can schedule another batch, hence the loop.
      await Promise.resolve();
      if ((!hasPendingRendererBatch() && !hasPendingFlowLayout()) || round >= MAX_FLUSH_ROUNDS) break;
    }
    await nextFrame();
  }

  function pendingFontFaces(): TLFontFace[] {
    const faces = new Map<string, TLFontFace>();
    for (const shape of editor.getCurrentPageShapes()) {
      for (const face of editor.fonts.getShapeFontFaces(shape)) faces.set(faceKey(face), face);
    }
    return [...faces.values()].filter((face) => !fontLoaded(face));
  }

  async function ensureFonts(deadline: number): Promise<void> {
    if (pendingFontFaces().length === 0) return;
    // Starts every load; the FontFace objects land in document.fonts and settle
    // to "loaded" or "error" there, so polling beats awaiting a promise that a
    // never-completing font would leave pending.
    void editor.fonts.loadRequiredFontsForCurrentPage().catch(() => undefined);
    for (;;) {
      const missing = pendingFontFaces();
      if (missing.length === 0) return;
      if (now() > deadline) {
        throw new Error(
          `page ${page()}: fonts did not load within ${EXPORT_SETTLE_TIMEOUT_MS}ms (${missing.map(faceLabel).join(", ")})`,
        );
      }
      await tick();
    }
  }

  function pendingMermaid(): MermaidShape[] {
    const diagrams = editor.getCurrentPageShapes().filter((shape) => shape.type === "solidraw-mermaid") as MermaidShape[];
    // Force the layout now for ready diagrams. An invalid source is ready too:
    // it exports the same error text the canvas shows.
    for (const diagram of diagrams) if (diagram.props.fontReady) getMermaidRenderState(diagram);
    return diagrams.filter((diagram) => !diagram.props.fontReady);
  }

  async function ensureMermaid(deadline: number): Promise<void> {
    let pending = pendingMermaid();
    if (pending.length === 0) return;
    for (;;) {
      if (now() > deadline) {
        throw new Error(
          `page ${page()}: ${pending.length} Mermaid diagram(s) did not get their font within ${EXPORT_SETTLE_TIMEOUT_MS}ms`,
        );
      }
      await tick();
      pending = pendingMermaid();
      if (pending.length === 0) return;
    }
  }

  function assetSnapshot(): { missing: TLAssetId[]; images: string[] } {
    const assetIds = new Set<TLAssetId>();
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== "image" && shape.type !== "video") continue;
      const assetId = (shape.props as { assetId?: unknown }).assetId;
      if (typeof assetId === "string" && assetId) assetIds.add(assetId as TLAssetId);
    }
    // The asset records the scene created, not DOM <img>: culled shapes have no
    // image element but still must be exportable.
    const missing: TLAssetId[] = [];
    const images: string[] = [];
    for (const id of assetIds) {
      const asset: TLAsset | undefined = editor.getAsset(id);
      if (!asset) {
        missing.push(id);
        continue;
      }
      // Registered video assets only need to exist; images must decode.
      if (asset.type === "image") images.push(String((asset.props as { src?: unknown }).src ?? ""));
    }
    return { missing, images };
  }

  async function ensureAssets(deadline: number): Promise<void> {
    let snapshot = assetSnapshot();
    while (snapshot.missing.length > 0) {
      if (now() > deadline) {
        throw new Error(`page ${page()}: media asset ${snapshot.missing[0]} was not registered within ${EXPORT_SETTLE_TIMEOUT_MS}ms`);
      }
      await tick();
      snapshot = assetSnapshot();
    }
    const images = snapshot.images.filter((src) => src);
    if (images.length === 0) return;
    await Promise.all(images.map((src) => decodeImage(src, page, deadline)));
  }

  async function settle(): Promise<void> {
    const deadline = now() + EXPORT_SETTLE_TIMEOUT_MS;
    for (;;) {
      const start = activity;
      await quietTurn();
      await ensureFonts(deadline);
      await ensureMermaid(deadline);
      await ensureAssets(deadline);
      // Flow layout must run after fonts, Mermaid and tables have measured,
      // not only when the reconcile first created the shapes.
      runFlowLayout(editor);
      if (activity === start) {
        settledAt = activity;
        return;
      }
      if (now() > deadline) {
        throw new Error(`page ${page()}: renderer batches did not settle within ${EXPORT_SETTLE_TIMEOUT_MS}ms`);
      }
    }
  }

  /** `exportImage` only pays for a settle when the scene moved since the last one. */
  async function ensureSettled(): Promise<void> {
    if (settledAt !== null && settledAt === activity) return;
    await settle();
  }

  return {
    settle,
    ensureSettled,
    /** A new page has new content even when the activity counter looks quiet. */
    invalidate() {
      settledAt = null;
    },
  };
}

function decodeImage(src: string, page: () => string, deadline: number): Promise<void> {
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
      reject(new Error(`page ${page()}: image ${src} did not decode within ${EXPORT_SETTLE_TIMEOUT_MS}ms`));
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

/** Delete every shape, binding and asset on the current page without history. */
function clearPage(editor: Editor): void {
  const shapes = editor.getCurrentPageShapes();
  const bindings = editor.store.allRecords().filter((record) => record.typeName === "binding");
  const assets = editor.store.allRecords().filter((record) => record.typeName === "asset");
  editor.run(
    () => {
      if (bindings.length > 0) editor.deleteBindings(bindings);
      if (shapes.length > 0) editor.deleteShapes(shapes.map((shape) => shape.id));
      if (assets.length > 0) editor.deleteAssets(assets);
    },
    { history: "ignore", ignoreShapeLock: true },
  );
}

/**
 * Export bounds, matching the contract these exports had on tldraw 3.
 *
 * tldraw 3 padded the union of the selected shapes' masked page bounds by
 * `padding`, except for a lone frame, which was clipped to its own bounds with
 * no padding. tldraw 5 changed the default: a frame or image that contains
 * every other selected shape ("export bounds container") suppresses the padding
 * entirely, so a page whose elements all live in one frame would export
 * unpadded. Passing the bounds explicitly keeps the documented rule and skips
 * that heuristic, which only applies to bounds tldraw computes itself.
 */
function exportBounds(editor: Editor, ids: TLShapeId[], padding: number): Box | undefined {
  const included = editor.getShapeAndDescendantIds(ids);
  let box: Box | undefined;
  for (const shape of editor.getCurrentPageShapes()) {
    if (!included.has(shape.id)) continue;
    if (editor.isShapeHidden(shape)) continue;
    const bounds = editor.getShapeMaskedPageBounds(shape.id);
    if (!bounds) continue;
    box = box ? box.union(bounds).clone() : bounds.clone();
  }
  if (!box) return undefined;
  const loneFrame = ids.length === 1 && editor.isShapeFrameLike(ids[0]!);
  if (!loneFrame) box.expandBy(padding);
  return box;
}

/** `"/" + page`, plus `"?" + query` when the query is non-empty. */
function pageImportUrl(page: string, query?: string): string {
  const base = page.startsWith("/") ? page : `/${page}`;
  return query ? `${base}?${query}` : base;
}

async function loadScene(page: string, query?: string): Promise<unknown> {
  try {
    const module = await import(/* @vite-ignore */ pageImportUrl(page, query));
    return (module as { default?: unknown }).default;
  } catch (error) {
    throw new Error(`page ${page} failed to load: ${messageOf(error)}`);
  }
}

/**
 * Install the bridge as soon as the editor mounts. With an `initialPage` (the
 * `?page=` export route) the module loads immediately and `ready()` waits for
 * it, exactly as before. Without one (`/__solidraw/export`), the surface is an
 * empty editor and `ready()` resolves `{ elements: [] }` until `loadPage`.
 */
export function installExportBridge(editor: Editor, initialPage?: string): void {
  let currentPage: string | null = null;
  let settlePage = initialPage ?? "";
  let initialFailure: Error | null = null;

  const settler = createSettler(editor, () => settlePage);

  /**
   * Swap the scene in place. Everything is cleared and the Solid root disposed
   * first, so a module that fails to import or a component that throws leaves
   * an empty surface and no live cleanup callbacks behind.
   */
  async function swapTo(page: string, query?: string): Promise<ExportInventory> {
    settlePage = page;
    currentPage = null;
    settler.invalidate();
    unmountScene();
    clearPage(editor);
    try {
      const Scene = await loadScene(page, query);
      if (typeof Scene !== "function") {
        throw new Error(`page ${page} has no default-export component`);
      }
      try {
        mountScene(() => Scene as () => unknown);
      } catch (error) {
        // mountScene disposed the root it created; keep the error wording.
        throw new Error(`page ${page} failed to render: ${messageOf(error)}`);
      }
      // Frame the scene so shape components mount and request their fonts.
      editor.zoomToFit({ animation: { duration: 0 } });
      await settler.ensureSettled();
      currentPage = page;
      return collectInventory(editor);
    } catch (error) {
      unmountScene();
      clearPage(editor);
      throw error;
    }
  }

  // Calls on one bridge are serialized: a second loadPage/exportImage waits for
  // the first to settle. A rejected task never blocks the queue.
  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // Start the initial load immediately, as the ?page= route did before; ready()
  // reports its rejection so a failed startup page names itself there.
  const initialSettled: Promise<void> = initialPage
    ? serialize(() => swapTo(initialPage)).then(
        () => undefined,
        (error: unknown) => {
          initialFailure = error instanceof Error ? error : new Error(`page ${initialPage} failed to render: ${messageOf(error)}`);
        },
      )
    : Promise.resolve();

  const bridge: SolidrawExportBridge = {
    async ready() {
      await initialSettled;
      if (initialFailure) throw initialFailure;
      await settler.ensureSettled();
      return collectInventory(editor);
    },

    loadPage(page: string, query?: string) {
      return serialize(() => swapTo(page, query));
    },

    async exportImage(keys, options) {
      if (!Array.isArray(keys) || keys.length === 0) {
        throw new Error("exportImage needs at least one element key");
      }
      await initialSettled;
      return serialize(async () => {
        const page = currentPage;
        if (!page) throw new Error("no page is loaded");
        settlePage = page;
        await settler.ensureSettled();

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
          // Bounds are explicit (see exportBounds), and tldraw expands explicit
          // bounds by `padding`, so the padding is applied here instead.
          padding: 0,
          scale: 1,
        };
        const bounds = exportBounds(editor, ids, options.padding);
        if (!bounds) throw new Error(`nothing to export on page ${page}`);
        exportOptions.bounds = bounds;
        // PNG pixel size comes from pixelRatio; SVG keeps tldraw's pixels 1:1.
        if (options.format === "png") exportOptions.pixelRatio = options.scale;

        const result = await editor.toImage(ids, exportOptions);
        const bytes = new Uint8Array(await result.blob.arrayBuffer());
        let { width, height } = result;
        if (options.format === "png") {
          // toImage reports the SVG's size. The contract wants the encoded
          // raster's pixel size (pixelRatio and tldraw's clamping included).
          ({ width, height } = pngSize(bytes));
        }
        return { base64: toBase64(bytes), width, height };
      });
    },
  };

  (window as unknown as ExportWindow).__solidrawExport = bridge;
}
