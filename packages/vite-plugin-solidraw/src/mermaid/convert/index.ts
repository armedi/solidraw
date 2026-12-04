/**
 * Entry point: freeze the displayed Pele result for one diagram shape. This
 * module lives in the renderer bundle (it already owns the displayed-result
 * seam and tldraw validation); the client bundle reaches it through
 * `vite-plugin-solidraw/renderer`.
 */
import type { Editor, TLShapeId } from "tldraw";
import { getDisplayedMermaidDiagram, MERMAID_PICTURE_CSS, scopeMermaidCss } from "../diagram.ts";
import { ConversionError, mapPrimitives } from "./map.ts";
import { readSvgTree } from "./svg-read.ts";
import type { ConvertResult } from "./types.ts";

export type {
  ConversionMapping, ConversionReport, ConvertFailure, ConvertFailureReason,
  ConvertResult, ConvertSuccess, ConvertedNode, ReportEntry, ReportSource,
} from "./types.ts";
export { ConversionError } from "./map.ts";

function notDisplayed(message: string): ConvertResult {
  return {
    ok: false,
    reason: "not-displayed",
    error: `${message} Bring the diagram into view, then convert it.`,
  };
}

function mountHost(
  svg: string,
  width: number,
  height: number,
  cssVariables: Record<string, string>,
  shapeId: string,
  css: string,
): HTMLElement {
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.setAttribute("data-solidraw-convert-host", "");
  (host as HTMLElement & { inert: boolean }).inert = true;
  Object.assign(host.style, {
    position: "fixed",
    left: "-200000px",
    top: "0px",
    width: `${Math.max(1, width)}px`,
    height: `${Math.max(1, height)}px`,
    pointerEvents: "none",
    userSelect: "none",
    overflow: "hidden",
    zIndex: "-1",
  });
  for (const [key, value] of Object.entries(cssVariables)) host.style.setProperty(key, value);
  const pictureStyle = document.createElement("style");
  pictureStyle.textContent = MERMAID_PICTURE_CSS;
  host.append(pictureStyle);
  const scopedCss = css ? scopeMermaidCss(shapeId, css) : "";
  if (scopedCss) {
    const scopedStyle = document.createElement("style");
    scopedStyle.textContent = scopedCss;
    host.append(scopedStyle);
  }
  const inner = document.createElement("div");
  inner.className = "solidraw-mermaid-picture";
  inner.setAttribute("data-mermaid-shape-id", shapeId);
  inner.setAttribute("data-mermaid-status", "ready");
  inner.style.width = "100%";
  inner.style.height = "100%";
  const wrapper = document.createElement("div");
  wrapper.style.width = "100%";
  wrapper.style.height = "100%";
  wrapper.innerHTML = svg;
  inner.append(wrapper);
  host.append(inner);
  document.body.appendChild(host);
  return host;
}

/**
 * Convert the exact SVG currently displayed for `shapeId`. Never calls Pele,
 * Mermaid or any layout engine: the displayed snapshot is the input.
 */
export function convertDisplayedDiagram(editor: Editor, shapeId: TLShapeId): ConvertResult {
  const shape = editor.getShape(shapeId);
  if (!shape) return { ok: false, reason: "not-a-diagram", error: "The selected shape no longer exists." };
  if (shape.type !== "solidraw-mermaid") {
    return { ok: false, reason: "not-a-diagram", error: "Only a displayed Mermaid diagram can be converted to editable shapes." };
  }
  const displayed = getDisplayedMermaidDiagram(shapeId);
  if (!displayed.ok) {
    if (displayed.message === "Diagram has not been displayed yet.") return notDisplayed(displayed.message);
    return { ok: false, reason: "render-error", error: displayed.message || "The diagram is in a render-error state and cannot be converted." };
  }
  if (!displayed.result.svg.trim()) return { ok: false, reason: "empty", error: "The displayed diagram has no SVG content to convert." };

  let host: HTMLElement | null = null;
  try {
    host = mountHost(
      displayed.result.svg,
      displayed.result.width,
      displayed.result.height,
      displayed.theme.cssVariables,
      shapeId,
      displayed.css,
    );
    const root = host.querySelector("svg");
    if (!root) return { ok: false, reason: "empty", error: "The displayed diagram has no SVG root to convert." };
    const picture = host.querySelector(".solidraw-mermaid-picture");
    const wrapper = picture?.firstElementChild;
    if (picture && wrapper) {
      const pictureStyle = getComputedStyle(picture);
      const wrapperStyle = getComputedStyle(wrapper);
      const rootStyle = getComputedStyle(root);
      const hidden = pictureStyle.display === "none" || wrapperStyle.display === "none";
      if (hidden) return { ok: false, reason: "empty", error: "This diagram is hidden by its CSS, so there is nothing to convert." };
      // `cumulativeOpacity` stops at the SVG root, so fold the picture and
      // wrapper opacity into the root before reading the tree. Visibility is
      // inherited and already checked by the tree reader per element.
      const effective = Number(rootStyle.opacity || "1") *
        Number(pictureStyle.opacity || "1") * Number(wrapperStyle.opacity || "1");
      if (Number.isFinite(effective) && effective !== Number(rootStyle.opacity || "1")) {
        (root as SVGSVGElement).style.opacity = String(effective);
      }
    }
    const { nodes, primitives } = readSvgTree(host, root as SVGSVGElement);
    if (!primitives.length) return { ok: false, reason: "empty", error: "This diagram contains no painted shapes to convert." };
    const textRuns = primitives.reduce((n, p) => n + (p.text?.runs.filter((r) => r.text.trim()).length ?? 0), 0);
    const mapped = mapPrimitives(editor, nodes, {
      source: displayed.source,
      type: displayed.result.mermaidType || displayed.result.type || "mermaid",
      width: displayed.result.width,
      height: displayed.result.height,
      isDarkMode: displayed.theme.isDarkMode,
      textRuns,
    });
    return { ok: true, source: displayed.source, children: mapped.children, report: mapped.report };
  } catch (error) {
    if (error instanceof ConversionError) return { ok: false, reason: error.reason, error: error.message };
    return {
      ok: false,
      reason: "unsupported",
      error: `The displayed diagram could not be converted: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    host?.remove();
  }
}
