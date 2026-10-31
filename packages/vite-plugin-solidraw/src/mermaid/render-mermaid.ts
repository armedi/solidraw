/**
 * Lay out Mermaid source in the browser. Mermaid is a dependency of the
 * solidraw plugin, loaded only when a `<mermaid>` tag is on the canvas — user
 * projects still depend only on solid-js.
 */
import { svgToParts, type MermaidPart } from "./svg-to-parts.ts";

let mermaidApi: {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string, container?: Element) => Promise<{ svg: string }>;
} | null = null;
let ready: Promise<void> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let renderSeq = 0;

async function loadMermaid() {
  if (mermaidApi) return mermaidApi;
  ready ??= (async () => {
    const mod = await import("mermaid");
    const api = mod.default;
    api.initialize({
      startOnLoad: false,
      securityLevel: "loose",
      fontFamily: "sans-serif",
      suppressErrorRendering: true,
      flowchart: { htmlLabels: true, useMaxWidth: false },
      sequence: { useMaxWidth: false },
      gantt: { useMaxWidth: false },
    });
    mermaidApi = api;
  })();
  await ready;
  return mermaidApi!;
}

function errorParts(message: string): MermaidPart[] {
  return [
    {
      id: "error",
      tag: "note",
      x: 0,
      y: 0,
      w: 320,
      h: 120,
      text: message.slice(0, 500),
      props: { color: "red", w: 320, h: 120 },
      children: [],
    },
  ];
}

/** Render one diagram. Calls are serialized — mermaid.render is not re-entrant. */
export function renderMermaidParts(source: string): Promise<MermaidPart[]> {
  const run = async (): Promise<MermaidPart[]> => {
    const text = source.trim();
    if (!text) return errorParts("Empty mermaid diagram");
    if (typeof document === "undefined") return errorParts("Mermaid layout needs a browser document");
    const api = await loadMermaid();
    const id = `solidrawm${(renderSeq++).toString(36)}`;
    const host = document.createElement("div");
    host.setAttribute("data-solidraw-mermaid-host", "1");
    host.style.cssText = "position:absolute;left:0;top:0;opacity:0;pointer-events:none;z-index:-1";
    document.body.appendChild(host);
    try {
      const { svg } = await api.render(id, text, host);
      const live = host.querySelector("svg");
      const el = live ?? new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("svg");
      if (!el) return errorParts("Mermaid did not return an SVG");
      const parts = svgToParts(el);
      return parts.length ? parts : errorParts("Mermaid diagram had no drawable shapes");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return errorParts(message || "Could not render mermaid diagram");
    } finally {
      host.remove();
    }
  };
  const pending = renderQueue.then(run, run);
  renderQueue = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}
