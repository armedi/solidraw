/**
 * The renderer bundle owns ALL Pele state. Client code must import these exports
 * through `vite-plugin-solidraw/renderer`, not this file (separate esbuild bundles).
 *
 * Conversion seam: getDisplayedMermaidDiagram(id) returns the exact RenderResult
 * and author css committed to the shape's DOM, never a fresh render. Mount
 * `result.svg` under `theme.cssVariables` to reproduce its computed styles
 * off-screen: an outer wrapper carries the variables, an inner
 * `class="solidraw-mermaid-picture"` `[data-mermaid-shape-id]` element is the
 * `@scope` root (see scopeMermaidCss), and MERMAID_PICTURE_CSS is installed as on
 * canvas. Theme changes only replace that CSS context, not the layout/result. A
 * culled shape retains its last displayed snapshot. An unpainted shape is not
 * convertible.
 */
import { PeleError, render, type RenderResult } from "pele";
import { DEFAULT_THEME, DefaultFontFaces, type Editor } from "tldraw";
import { LruMap } from "../shared/lru.ts";
import type { MermaidShape } from "../shared/shapes.ts";

export type { MermaidShape } from "../shared/shapes.ts";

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

/** Escape a shape id for a double-quoted CSS attribute selector. */
function escapeCssAttributeValue(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "\\" || char === '"') out += `\\${char}`;
    else if (code <= 0x1f || code === 0x7f) out += `\\${code.toString(16)} `;
    else out += char;
  }
  return out;
}

const isCssWhitespace = (char: string | undefined) => char != null && " \t\n\r\f".includes(char);
const isCssIdentChar = (char: string | undefined) => char != null && /[A-Za-z0-9_-]/.test(char);
const isHexDigit = (char: string | undefined) => char != null && /[0-9A-Fa-f]/.test(char);

/** At-rules whose effects are document-global even inside `@scope`. */
const GLOBAL_AT_RULES = new Set([
  "keyframes", "-webkit-keyframes", "-moz-keyframes", "-o-keyframes",
  "property", "font-face", "counter-style", "font-feature-values",
  "font-palette-values", "color-profile", "position-try", "view-transition",
]);

/** Read a CSS name from `start`, decoding escapes; stop at the first non-name char. */
function readCssName(css: string, start: number): { name: string; end: number } {
  let name = "";
  let i = start;
  while (i < css.length) {
    const char = css[i]!;
    if (isCssIdentChar(char) || char.codePointAt(0)! > 0x7f) {
      name += char;
      i++;
      continue;
    }
    if (char !== "\\") break;
    // Escape: up to six hex digits plus optional whitespace, else the next char.
    let j = i + 1;
    if (isHexDigit(css[j])) {
      let hex = "";
      while (hex.length < 6 && isHexDigit(css[j])) hex += css[j++]!;
      if (isCssWhitespace(css[j])) j++;
      const code = Number.parseInt(hex, 16);
      name += code === 0 || code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
    } else if (css[j] !== undefined && css[j] !== "\n" && css[j] !== "\r" && css[j] !== "\f") {
      name += css[j]!;
      j++;
    } else {
      break;
    }
    i = j;
  }
  return { name, end: i };
}

/**
 * Track brace nesting outside CSS strings, comments, escapes, and unquoted
 * `url(...)` tokens. Unmatched closing braces are dropped (they could otherwise
 * close the `@scope` block early and leak author rules into tldraw), dangling
 * strings/comments/URLs are terminated, and unclosed braces are closed.
 */
function balanceCssBraces(input: string): string {
  // CSS preprocessing folds CRLF, CR and form feeds into one newline. Do the
  // same so escaped line continuations and name-escape whitespace agree with
  // the browser.
  const css = input.replace(/\r\n?|\f/g, "\n");
  let out = "";
  let depth = 0;
  let state: "code" | "single" | "double" | "comment" | "url" = "code";
  // Document-global at-rules (keyframes, @property, fonts) cannot be scoped by
  // @scope; skip them rather than let them change other diagrams or the editor.
  let skipping = false;
  let skipDepth = 0;
  const write = (text: string) => { if (!skipping) out += text; };
  const endSkip = () => { skipping = false; out += " "; };
  for (let i = 0; i < css.length; i++) {
    const char = css[i]!;
    const next = css[i + 1];
    if (state === "comment") {
      write(char);
      if (char === "*" && next === "/") {
        write("/");
        i++;
        state = "code";
      }
      continue;
    }
    if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (char === "\\") {
        if (next === undefined) continue;
        write(char);
        write(next);
        i++;
        continue;
      }
      if (char === quote) {
        write(char);
        state = "code";
        continue;
      }
      write(char);
      // An unescaped newline makes this a "bad string"; the browser resumes
      // tokenizing ordinary code after it, so braces must count again.
      if (char === "\n") state = "code";
      continue;
    }
    if (state === "url") {
      if (char === "\\") {
        if (next === undefined) continue;
        write(char);
        write(next);
        i++;
        continue;
      }
      write(char);
      if (char === ")") state = "code";
      continue;
    }
    if (char === "/" && next === "*") {
      write("/*");
      i++;
      state = "comment";
      continue;
    }
    if (char === '"' || char === "'") {
      write(char);
      state = char === '"' ? "double" : "single";
      continue;
    }
    // An unquoted url(...) is one token: braces inside it are URL data, not
    // block delimiters. The name is decoded so escapes (`\75 rl(`) and case
    // variants cannot hide a URL from this scanner while the browser still sees
    // one. Quoted forms fall through to the string rules.
    if (
      (char === "u" || char === "U" || char === "\\") &&
      !isCssIdentChar(css[i - 1]) && css[i - 1] !== "#" && css[i - 1] !== "@"
    ) {
      const { name, end } = readCssName(css, i);
      if (name.toLowerCase() === "url" && css[end] === "(") {
        let after = end + 1;
        while (after < css.length && isCssWhitespace(css[after])) after++;
        const nextNonSpace = css[after];
        write(css.slice(i, end + 1));
        i = end;
        if (nextNonSpace !== "'" && nextNonSpace !== '"' && nextNonSpace !== ")") state = "url";
        continue;
      }
    }
    if (char === "\\") {
      if (next === undefined) continue;
      write(char);
      write(next);
      i++;
      continue;
    }
    if (skipping) {
      if (char === ";" && skipDepth === 0) {
        endSkip();
        continue;
      }
      if (char === "{") {
        skipDepth++;
        continue;
      }
      if (char === "}") {
        if (skipDepth === 0) endSkip();
        else {
          skipDepth--;
          if (skipDepth === 0) endSkip();
        }
        continue;
      }
      continue;
    }
    if (char === "@") {
      const start = i + 1;
      const { name, end } = readCssName(css, start);
      if (GLOBAL_AT_RULES.has(name.toLowerCase())) {
        out += " ";
        skipping = true;
        skipDepth = 0;
        i = end - 1;
        continue;
      }
    }
    if (char === "{") {
      depth++;
      out += char;
      continue;
    }
    if (char === "}") {
      if (depth > 0) {
        depth--;
        out += char;
      } else {
        // Neutralize rather than delete: removing a delimiter can join the
        // tokens around it (e.g. `u}rl(` becomes a URL token for the browser).
        out += " ";
      }
      continue;
    }
    out += char;
  }
  if (!skipping) {
    if (state === "single" || state === "double") out += state === "single" ? "'" : '"';
    else if (state === "comment") out += "*/";
    else if (state === "url") out += ")";
  }
  if (depth > 0) out += "}".repeat(depth);
  return out;
}

/**
 * Isolate author CSS to one rendered diagram. The `@scope` root is the
 * `[data-mermaid-shape-id]` element, so `:scope` targets it and every other
 * selector only reaches its descendants.
 */
export function scopeMermaidCss(shapeId: string, css: string): string {
  const source = css.trim();
  if (!source) return "";
  const body = balanceCssBraces(source);
  if (!body.trim()) return "";
  return `@scope ([data-mermaid-shape-id="${escapeCssAttributeValue(shapeId)}"]) {\n${body}\n}`;
}

export function getMermaidThemeContext(isDarkMode: boolean) {
  const t = DEFAULT_THEME.colors[isDarkMode ? "dark" : "light"];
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
export type DisplayedMermaidDiagram = MermaidRenderState & { theme: MermaidThemeContext; css: string };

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

export function publishDisplayedMermaidDiagram(
  id: string,
  state: MermaidRenderState,
  theme: MermaidThemeContext,
  css = "",
) {
  displayed.set(id, { ...state, theme, css });
}

export function getDisplayedMermaidDiagram(id: string): DisplayedMermaidDiagram {
  return displayed.get(id) ?? {
    ok: false, source: "", message: "Diagram has not been displayed yet.", theme: getMermaidThemeContext(false), css: "",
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
