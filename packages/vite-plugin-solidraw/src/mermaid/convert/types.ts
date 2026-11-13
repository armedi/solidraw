/** Contracts for freezing a displayed Pele SVG into native JSX shape nodes. */
import type { ConvertedNode } from "../../server/convert-mermaid.ts";

export type { ConvertedNode };

/** One structured item in the conversion report (T4 renders these in a dialog). */
export type ReportEntry = {
  /** Stable machine-readable kind, e.g. "rounded-corners" or "gradient-fill". */
  kind: string;
  count: number;
  /** One human sentence naming what changed and what remains approximate. */
  message: string;
  /** Set when the entry excuses one source primitive rather than a whole class. */
  sourceIndex?: number;
  /** Set when the entry excuses one text run inside that primitive. */
  runIndex?: number;
};

export type ReportSource = {
  tag: string;
  className: string;
  dataId: string | null;
  /** Root-SVG (diagram-local) bounds, rounded to 2 decimals. */
  bbox: [number, number, number, number];
};

/**
 * The converter's own source→output ledger. E2E resolves `targetPaths` (either
 * "3" at the top level or "2/0/1" under nested groups) against T2's returned
 * structural ids to measure the shapes actually rendered by tldraw.
 */
export type ConversionMapping = {
  sourceIndex: number;
  source: ReportSource;
  /** Pre-order paths into `children`; empty when the primitive was omitted. */
  targetPaths: string[];
  /** "converted": painted as these shapes. "merged": folded into another primitive's shape. */
  role: "converted" | "merged" | "omitted";
  /** Human-readable note for the fidelity report. */
  note: string;
  /** Predicted page-bounds error (px) against the source primitive, excluding stroke width. */
  boundsError: number;
};

export type ConversionReport = {
  version: 1;
  diagramType: string;
  width: number;
  height: number;
  /** Painted leaf primitives visited, including images and markers. */
  painted: number;
  converted: number;
  merged: number;
  omitted: number;
  /** Non-empty text runs across all `<text>` elements. */
  textRuns: number;
  groups: number;
  /** All emitted native shapes, including nested groups and T2's outer group. */
  shapes: number;
  /** Achieved stroke widths, measured from tldraw's size/scale rules. */
  strokes: Array<{ kind: "geo" | "line" | "arrow" | "draw"; sourceWidth: number; renderedWidth: number; count: number }>;
  approximations: ReportEntry[];
  omissions: ReportEntry[];
  merges: ReportEntry[];
  notes: string[];
  mapping: ConversionMapping[];
  /** Max predicted bounds error over non-text primitives (px). */
  maxBoundsError: number;
};

export type ConvertSuccess = {
  ok: true;
  /** Exact Mermaid source of the displayed diagram; pass to T2 as `expectedSource`. */
  source: string;
  children: ConvertedNode[];
  report: ConversionReport;
};

export type ConvertFailureReason = "render-error" | "not-a-diagram" | "unsupported" | "empty" | "not-displayed";

export type ConvertFailure = { ok: false; reason: ConvertFailureReason; error: string };

export type ConvertResult = ConvertSuccess | ConvertFailure;
