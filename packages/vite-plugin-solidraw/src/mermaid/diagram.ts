/**
 * The renderer bundle owns ALL Pele state. Client code must import these exports
 * through `vite-plugin-solidraw/renderer`, not this file (separate esbuild bundles).
 *
 * Conversion seam: getDisplayedMermaidDiagram(id) returns the exact RenderResult
 * committed to the shape's DOM, never a fresh render. Mount `result.svg` under
 * `theme.cssVariables` to reproduce its computed styles off-screen. All text uses
 * fontFamily (including mono labels); give the host class="solidraw-mermaid-picture"
 * and install MERMAID_PICTURE_CSS as on canvas.
 * Theme changes only replace that CSS context, not the layout/result. A culled
 * shape retains its last displayed snapshot. An unpainted shape is not convertible.
 */
import { PeleError, render, type RenderResult } from "pele";
import { DefaultFontFaces, getDefaultColorTheme, type Editor, type TLBaseShape } from "tldraw";
import { LruMap } from "../shared/lru.ts";

export type MermaidShape = TLBaseShape<"solidraw-mermaid", {
  source: string;
  w: number;
  h: number;
  fontReady: boolean;
}>;

export const MERMAID_FONT_FAMILY = "tldraw_sans, sans-serif";
export const MERMAID_FONT_SIZE = 16;
export const MERMAID_DEFAULT_SIZE = { w: 320, h: 180 };
export const MERMAID_FONT_FACES = [
  DefaultFontFaces.tldraw_sans.normal.normal,
  DefaultFontFaces.tldraw_sans.normal.bold,
  DefaultFontFaces.tldraw_sans.italic.normal,
  DefaultFontFaces.tldraw_sans.italic.bold,
];

export const MERMAID_PICTURE_CSS = `.solidraw-mermaid-picture, .solidraw-mermaid-picture * {
  pointer-events: none !important; user-select: none !important; -webkit-user-select: none !important;
}
.solidraw-mermaid-picture text, .solidraw-mermaid-picture tspan {
  font-family: ${MERMAID_FONT_FAMILY} !important;
}`;

export function getMermaidThemeContext(isDarkMode: boolean) {
  const t = getDefaultColorTheme({ isDarkMode });
  return {
    isDarkMode,
    cssVariables: {
      "--pele-bg": t.background,
      "--pele-fg": t.black.solid,
      "--pele-fg-on-light": "#1f1f1f",
      "--pele-fg-on-dark": "#ffffff",
      "--pele-muted": t.grey.solid,
      "--pele-line": t.black.solid,
      "--pele-surface": t.grey.semi,
      "--pele-surface-alt": t.grey.fill,
      "--pele-border": t.grey.solid,
      "--pele-accent": t.blue.solid,
      "--pele-critical": t.red.solid,
      "--pele-error": t.red.solid,
      "--pele-font": MERMAID_FONT_FAMILY,
      "--pele-font-mono": MERMAID_FONT_FAMILY,
      "--pele-series-1": t.blue.solid,
      "--pele-series-2": t.orange.solid,
      "--pele-series-3": t.green.solid,
      "--pele-series-4": t.red.solid,
      "--pele-series-5": t["light-blue"].solid,
      "--pele-series-6": t.yellow.solid,
      "--pele-series-7": t.violet.solid,
      "--pele-series-8": t["light-red"].solid,
      "--pele-title-weight": "bold",
      "--pele-heading-weight": "bold",
      "--pele-bold-weight": "bold",
      "--pele-radius": "4px",
    },
  };
}

export type MermaidThemeContext = ReturnType<typeof getMermaidThemeContext>;
export type MermaidRenderState =
  | { ok: true; source: string; result: RenderResult; fontFamily: string; fontSize: number; idPrefix: string }
  | { ok: false; source: string; message: string };
export type DisplayedMermaidDiagram = MermaidRenderState & { theme: MermaidThemeContext };

// Pin Gantt's clock for the editor session. Keep successful/error results for
// source undo/redo as well as incidental React renders, independent of viewport.
const now = Date.now();
/**
 * Pele's render results are pure in (shape id, source, fontReady) but heavy to
 * recompute. The editor keeps this for its whole lifetime, so bound it: a hit
 * refreshes recency and the oldest of 128 entries is evicted. `displayed` is
 * pruned by the after-delete handler instead.
 */
const RENDER_CACHE_CAPACITY = 128;
const renders = new LruMap<string, MermaidRenderState>(RENDER_CACHE_CAPACITY);
const displayed = new Map<string, DisplayedMermaidDiagram>();
const readyEditors = new WeakSet<Editor>();

function idPrefixFor(shapeId: string) {
  // Encode every code point, rather than replacing punctuation (which collides).
  return `solidraw-${Array.from(shapeId, (c) => c.codePointAt(0)!.toString(16)).join("-")}`;
}

export function getMermaidRenderState(shape: MermaidShape): MermaidRenderState {
  const { source, fontReady } = shape.props;
  const key = JSON.stringify([shape.id, source, fontReady]);
  const cached = renders.get(key);
  if (cached) return cached;
  let state: MermaidRenderState;
  if (!source.trim()) state = { ok: false, source, message: "Mermaid source is empty." };
  else if (!fontReady) state = { ok: false, source, message: "Loading diagram font…" };
  else {
    const idPrefix = idPrefixFor(shape.id);
    try {
      const result = render(source, {
        responsive: false,
        autoDirection: false,
        idPrefix,
        fontFamily: MERMAID_FONT_FAMILY,
        fontFamilyMono: MERMAID_FONT_FAMILY,
        fontSize: MERMAID_FONT_SIZE,
        links: false,
        // Project source already runs arbitrary code. Allow Pele's default safe
        // http/https (and relative) images; no icons/math or author options.
        images: true,
        now,
      });
      state = { ok: true, source, result, fontFamily: MERMAID_FONT_FAMILY, fontSize: MERMAID_FONT_SIZE, idPrefix };
    } catch (error) {
      state = {
        ok: false, source,
        message: error instanceof PeleError ? error.message : `Could not render diagram: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  renders.set(key, state);
  return state;
}

export function prepareMermaidShape(editor: Editor, shape: MermaidShape): MermaidShape {
  const next = { ...shape, props: { ...shape.props, fontReady: readyEditors.has(editor) } };
  const state = getMermaidRenderState(next);
  if (state.ok) {
    next.props.w = state.result.width;
    next.props.h = state.result.height;
  }
  return next;
}

export function publishDisplayedMermaidDiagram(id: string, state: MermaidRenderState, theme: MermaidThemeContext) {
  displayed.set(id, { ...state, theme });
}

export function getDisplayedMermaidDiagram(id: string): DisplayedMermaidDiagram {
  return displayed.get(id) ?? {
    ok: false, source: "", message: "Diagram has not been displayed yet.", theme: getMermaidThemeContext(false),
  };
}

/** Load every sans face before the first measurement, including bold/italic. */
export function initializeMermaidFonts(editor: Editor) {
  const checkReady = () => {
    if (editor.isDisposed || readyEditors.has(editor)) return;
    const ready = MERMAID_FONT_FACES.every((face) => [...document.fonts].some((f) =>
      f.family === face.family && f.style === face.style && f.weight === face.weight && f.status === "loaded"
    ));
    if (!ready) return;
    readyEditors.add(editor);
    editor.store.mergeRemoteChanges(() => {
      editor.run(() => {
        editor.updateShapes(editor.getCurrentPageShapes().filter((s) => s.type === "solidraw-mermaid")
          .map((s) => ({ id: s.id, type: s.type, props: { fontReady: true } })));
      }, { history: "ignore", ignoreShapeLock: true });
    });
  };
  document.fonts.addEventListener("loadingdone", checkReady);
  void Promise.all(MERMAID_FONT_FACES.map((face) => editor.fonts.ensureFontIsLoaded(face))).then(checkReady);
  const off = editor.sideEffects.registerAfterDeleteHandler("shape", (shape) => displayed.delete(shape.id));
  return () => {
    document.fonts.removeEventListener("loadingdone", checkReady);
    off();
  };
}
