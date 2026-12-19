/**
 * Framework-independent types for the Auto Layout solver.
 *
 * The solver knows nothing about tldraw or the DOM. Renderer adapters supply
 * intrinsic sizes through a `LayoutMeasurer`, and tests can use simple fakes.
 */

export type SizeDecl =
  | { kind: "fixed"; value: number }
  | { kind: "hug"; explicit: boolean }
  | { kind: "fill" };

export type SizeValue = number | "hug" | "fill";

export type FlowDirection = "column" | "row";
export type FlowAlign = "start" | "middle" | "end";
export type FlowJustify = "start" | "middle" | "end" | "space-between";

export type FlowPadding = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

export type FlowSpec = {
  direction: FlowDirection;
  gap: number;
  padding: FlowPadding;
  align: FlowAlign;
  justify: FlowJustify;
};

export type LayoutNode = {
  /** Stable identity; the renderer uses the tldraw shape id. */
  id: string;
  /** Declared outer width/height on this node. */
  w: SizeDecl;
  h: SizeDecl;
  /**
   * Whether the shape type can actually take an explicit width/height.
   * `false` makes a fill/hug/fixed declaration fall back to natural size.
   */
  canSet?: { w?: boolean; h?: boolean };
  /** Non-null when this node lays out its children in flow. */
  flow: FlowSpec | null;
  /** Whether this node participates in its flow parent's layout. */
  inFlow: boolean;
  /** Overlay nodes (arrows) are excluded from flow sizing and placement. */
  overlay?: boolean;
  /** Explicit absolute position relative to the parent (detached/overlay/root). */
  x?: number;
  y?: number;
  children: LayoutNode[];
};

export type LayoutMeasurer = {
  /** Natural (max-content) width when this node hugs its content. */
  naturalWidth(id: string): number;
  /** Natural height when this node has the given resolved outer width. */
  heightAt(id: string, width: number): number;
};

export type ResolvedBox = {
  /** Position relative to the parent shape. */
  x: number;
  y: number;
  w: number;
  h: number;
};

export type LayoutResult = Map<string, ResolvedBox>;
