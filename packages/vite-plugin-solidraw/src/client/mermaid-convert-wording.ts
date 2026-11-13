/**
 * Plain-language presentation for the converter's diagnostic report.
 *
 * T3's `ReportEntry.kind` and `message` are the diagnostic record and stay
 * unchanged. This module is the user-facing layer: one short sentence per kind
 * with the count worked in naturally. Unknown kinds fall back to the converter's
 * own sentence rather than disappearing. `mermaid-convert-wording.test.ts`
 * scans the converter for `addEntry` kinds and the `notes` array so a new kind
 * fails the test until it gets wording here.
 */

export const MERMAID_REPORT_KINDS = [
  "stroke-width",
  "gradient-fill",
  "clip-path",
  "mask",
  "filter",
  "link",
  "alpha",
  "fill-stroke-split",
  "text-outline",
  "text-colour",
  "fill-outline-split",
  "draw-fill",
  "rounded-corners",
  "ellipse-transform",
  "rect-transform",
  "edge-label-stacking",
  "native-arrowheads",
  "marker-arrowhead",
  "image",
  "use",
  "other",
] as const;

export type MermaidReportKind = (typeof MERMAID_REPORT_KINDS)[number];

type Wording = (count: number) => string;

/**
 * Each sentence names the change and includes the count in words, so the
 * dialog never shows a bare "4×" or a raw report identifier.
 */
export const MERMAID_REPORT_WORDING: Record<MermaidReportKind, Wording> = {
  "stroke-width": (n) =>
    n === 1 ? "1 stroke uses the nearest tldraw width." : `${n} strokes use the nearest tldraw widths.`,
  "gradient-fill": (n) =>
    n === 1 ? "1 gradient becomes a solid colour." : `${n} gradients become solid colours.`,
  "clip-path": (n) =>
    n === 1 ? "1 clipped area is shown in full." : `${n} clipped areas are shown in full.`,
  mask: (n) =>
    n === 1 ? "1 masked area is shown in full." : `${n} masked areas are shown in full.`,
  filter: (n) =>
    n === 1 ? "1 visual effect is not reproduced." : `${n} visual effects are not reproduced.`,
  link: (n) =>
    n === 1 ? "1 link is not carried over." : `${n} links are not carried over.`,
  alpha: (n) =>
    n === 1
      ? "1 shape uses one transparency for its fill and line."
      : `${n} shapes use one transparency for their fill and line.`,
  "fill-stroke-split": (n) =>
    n === 1
      ? "1 shape becomes a fill plus a separate outline."
      : `${n} shapes become a fill plus a separate outline.`,
  "text-outline": (n) =>
    n === 1
      ? "1 text label gets the thin outline tldraw draws around all text."
      : `${n} text labels get the thin outline tldraw draws around all text.`,
  "text-colour": (n) =>
    n === 1
      ? "1 coloured part of a label uses the label's main colour."
      : `${n} coloured parts of labels use the label's main colour.`,
  "fill-outline-split": (n) =>
    n === 1
      ? "1 filled shape is drawn as a fill plus a separate outline."
      : `${n} filled shapes are drawn as a fill plus a separate outline.`,
  "draw-fill": (n) =>
    n === 1 ? "1 oddly shaped fill is smoothed." : `${n} oddly shaped fills are smoothed.`,
  "rounded-corners": (n) =>
    n === 1 ? "1 rounded corner becomes square." : `${n} rounded corners become square.`,
  "ellipse-transform": (n) =>
    n === 1 ? "1 skewed circle becomes a regular ellipse." : `${n} skewed circles become regular ellipses.`,
  "rect-transform": (n) =>
    n === 1 ? "1 skewed rectangle becomes upright." : `${n} skewed rectangles become upright.`,
  "edge-label-stacking": (n) =>
    n === 1
      ? "1 edge label is a separate shape, so moving the edge does not move it."
      : `${n} edge labels are separate shapes, so moving an edge does not move its label.`,
  "native-arrowheads": (n) =>
    n === 1
      ? "1 arrowhead is drawn by tldraw, so its size may differ."
      : `${n} arrowheads are drawn by tldraw, so their sizes may differ.`,
  "marker-arrowhead": (n) =>
    n === 1
      ? "1 arrowhead is folded into the tldraw arrowhead."
      : `${n} arrowheads are folded into tldraw arrowheads.`,
  image: (n) =>
    n === 1 ? "1 embedded image is left out." : `${n} embedded images are left out.`,
  use: (n) =>
    n === 1 ? "1 reused graphic is left out." : `${n} reused graphics are left out.`,
  other: (n) =>
    n === 1 ? "1 unsupported graphic is left out." : `${n} unsupported graphics are left out.`,
};

/**
 * T3's always-true notes keyed by their exact diagnostic sentence. A changed
 * note falls back to the original instead of being dropped.
 */
export const MERMAID_REPORT_NOTE_WORDING: Record<string, string> = {
  "Colours, fonts and stroke widths are approximated with the nearest tldraw palette and style values.":
    "Colours, fonts and line widths are close to the Mermaid picture, not exact.",
  "Connectors are not attached to nodes; moving a node will not move an arrow. Drag an arrow end onto a shape to bind it and hand routing to tldraw.":
    "Arrows are not attached to the shapes they connect. Moving a shape leaves its arrows behind; drag an arrow end onto a shape to attach it.",
  "Long routes are lines with separate arrowhead shapes; they keep the frozen route until edited.":
    "Long arrows are a line plus a separate arrowhead. They keep their current route until you edit them.",
  "Labels are separate text shapes. They are grouped with their node or edge-label background where the SVG groups them.":
    "Labels are separate text shapes, grouped with their background where the diagram had one.",
  "The replacement group's bounds are the union of its content, so they are smaller than the diagram picture's padded viewport.":
    "The new group is only as large as its shapes, so its selection box is smaller than the old diagram's box.",
};

export function plainReportMessage(kind: string, count: number, fallback: string): string {
  const wording = MERMAID_REPORT_WORDING[kind as MermaidReportKind];
  return wording ? wording(count) : fallback;
}

export function plainReportNote(note: string): string {
  return MERMAID_REPORT_NOTE_WORDING[note] ?? note;
}
