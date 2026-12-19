/**
 * Compile-time parity: every native JSX tag exposes exactly the matching
 * `@tldraw/tlschema` prop keys plus SoliDraw's structural fields and the
 * documented bridges. This file is checked by `tsconfig.parity.json`.
 */
import type {
  TLArrowShapeProps,
  TLBookmarkShapeProps,
  TLDrawShapeProps,
  TLEmbedShapeProps,
  TLFrameShapeProps,
  TLGeoShapeProps,
  TLGroupShapeProps,
  TLHighlightShapeProps,
  TLImageShapeProps,
  TLLineShapeProps,
  TLNoteShapeProps,
  TLTextShapeProps,
  TLVideoShapeProps,
} from "@tldraw/tlschema";
import type {
  ArrowProps,
  BookmarkProps,
  DrawProps,
  EmbedProps,
  FlowContainerProps,
  FrameProps,
  GeoProps,
  GroupProps,
  HighlightProps,
  ImageProps,
  LayoutCommon,
  LineProps,
  NoteProps,
  ShapeEventProps,
  SolidrawShapeRef,
  StackProps,
  TextProps,
  VideoProps,
} from "../jsx";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

/** Keys the tag adds beyond its tldraw props. */
type Extra<Props, Common extends PropertyKey> = Exclude<keyof Props, keyof LayoutCommon | Common>;
type Missing<Props, Schema> = Exclude<keyof Schema, keyof Props>;

/**
 * `LayoutCommon` is shared by every tag, so an alias added there would pass a
 * per-tag comparison. Pin it to exactly the structural/event/id fields.
 */
type LayoutCoreKeys = "x" | "y" | "rotation" | "opacity" | "isLocked" | "meta" | "ref" | "data-solidraw-id" | "id";
type _LayoutCommonKeys = Assert<Equal<keyof LayoutCommon, LayoutCoreKeys | keyof ShapeEventProps>>;

type _TextExtra = Assert<Equal<Extra<TextProps, "children">, keyof TLTextShapeProps>>;
type _TextMissing = Assert<Equal<Missing<TextProps, TLTextShapeProps>, never>>;
type _GeoExtra = Assert<Equal<Extra<GeoProps, "children">, keyof TLGeoShapeProps>>;
type _GeoMissing = Assert<Equal<Missing<GeoProps, TLGeoShapeProps>, never>>;
type _NoteExtra = Assert<Equal<Extra<NoteProps, "children">, keyof TLNoteShapeProps>>;
type _NoteMissing = Assert<Equal<Missing<NoteProps, TLNoteShapeProps>, never>>;
type _ArrowExtra = Assert<Equal<Extra<ArrowProps, "children">, keyof TLArrowShapeProps>>;
type _ArrowMissing = Assert<Equal<Missing<ArrowProps, TLArrowShapeProps>, never>>;
type _LineExtra = Assert<Equal<Extra<LineProps, never>, keyof TLLineShapeProps>>;
type _LineMissing = Assert<Equal<Missing<LineProps, TLLineShapeProps>, never>>;
type _DrawExtra = Assert<Equal<Extra<DrawProps, never>, keyof TLDrawShapeProps>>;
type _DrawMissing = Assert<Equal<Missing<DrawProps, TLDrawShapeProps>, never>>;
type _HighlightExtra = Assert<Equal<Extra<HighlightProps, never>, keyof TLHighlightShapeProps>>;
type _HighlightMissing = Assert<Equal<Missing<HighlightProps, TLHighlightShapeProps>, never>>;
type _FrameExtra = Assert<Equal<Extra<FrameProps, "children" | keyof FlowContainerProps>, keyof TLFrameShapeProps>>;
type _FrameMissing = Assert<Equal<Missing<FrameProps, TLFrameShapeProps>, never>>;
type _FlowKeys = Assert<Equal<keyof FlowContainerProps, "direction" | "gap" | "padding" | "align" | "justify">>;
type _StackExtra = Assert<Equal<Extra<StackProps, "children" | keyof FlowContainerProps>, "w" | "h" | "color" | "fill" | "dash" | "size">>;
type _GroupExtra = Assert<Equal<Extra<GroupProps, "children">, keyof TLGroupShapeProps>>;
type _GroupMissing = Assert<Equal<Missing<GroupProps, TLGroupShapeProps>, never>>;
type _ImageExtra = Assert<Equal<Extra<ImageProps, "src">, keyof TLImageShapeProps>>;
type _ImageMissing = Assert<Equal<Missing<ImageProps, TLImageShapeProps>, never>>;
type _VideoExtra = Assert<Equal<Extra<VideoProps, "src">, keyof TLVideoShapeProps>>;
type _VideoMissing = Assert<Equal<Missing<VideoProps, TLVideoShapeProps>, never>>;
type _BookmarkExtra = Assert<Equal<Extra<BookmarkProps, never>, keyof TLBookmarkShapeProps>>;
type _BookmarkMissing = Assert<Equal<Missing<BookmarkProps, TLBookmarkShapeProps>, never>>;
type _EmbedExtra = Assert<Equal<Extra<EmbedProps, never>, keyof TLEmbedShapeProps>>;
type _EmbedMissing = Assert<Equal<Missing<EmbedProps, TLEmbedShapeProps>, never>>;

// A bare ref works both untyped (`any`) and with the exported nominal type.
let _untypedRef;
const _typedRef: SolidrawShapeRef = {};
const _refTerminal: ArrowProps = { start: _untypedRef, end: _typedRef };

// The approved bridges and native forms must type-check.
const _arrowBinding: ArrowProps = { start: { to: {}, normalizedAnchor: { x: 0.25, y: 0.5 }, isPrecise: true }, end: { x: 1, y: 2 } };
const _lineRecord: LineProps = { points: { a1: { id: "a1", index: "a1", x: 0, y: 0 } } };
const _drawPath: DrawProps = { segments: [{ type: "free", path: "abc", dim: 2 }] };
const _imageSrc: ImageProps = { src: "/image.png", crop: { topLeft: { x: 0, y: 0 }, bottomRight: { x: 1, y: 1 } } };
const _flowFrame: FrameProps = { direction: "row", gap: 12, padding: [8, 16], align: "middle", justify: "space-between", w: "fill", h: "hug" };
const _flowStack: StackProps = { direction: "column", padding: [1, 2, 3, 4], w: 320, h: "fill", fill: "semi", color: "blue", dash: "solid", size: "m" };
const _flowText: TextProps = { w: "fill", autoSize: false };
// @ts-expect-error only the three layout sizing values are accepted
const _noBadSize: StackProps = { w: "stretch" };
// @ts-expect-error padding only accepts 1, 2 or 4 values
const _noBadPadding: FrameProps = { padding: [1, 2, 3] };

// Arrow terminals: a real binding object and a point type-check; malformed ones do not.
const _arrowPoint: ArrowProps = { start: { x: 0, y: 0 } };
// @ts-expect-error an incomplete point is not a terminal
const _noPartialPoint: ArrowProps = { start: { x: 1 } };
// @ts-expect-error a misspelled binding prop is not a terminal
const _noBadBindingKey: ArrowProps = { start: { to: {}, normalisedAnchor: { x: 0, y: 0 } } };
// @ts-expect-error a binding prop has its tldraw type
const _noBadAnchorType: ArrowProps = { start: { to: {}, normalizedAnchor: "x" } };

// Dropped aliases and bogus props must stay rejected.
// @ts-expect-error `text` attribute was removed from <text>
const _noTextAttr: TextProps = { text: "x" };
// @ts-expect-error `fontSize` alias was removed from <text>
const _noFontSize: TextProps = { fontSize: "l" };
// @ts-expect-error `width` alias was removed
const _noWidth: GeoProps = { width: 10 };
// @ts-expect-error `height` alias was removed
const _noHeight: GeoProps = { height: 10 };
// @ts-expect-error geo has no corner radius
const _noRadius: GeoProps = { r: 10 };
// @ts-expect-error arrow `label` alias was removed
const _noLabel: ArrowProps = { label: "x" };
// @ts-expect-error `startHead` alias was removed
const _noStartHead: ArrowProps = { startHead: "arrow" };
// @ts-expect-error `endHead` alias was removed
const _noEndHead: ArrowProps = { endHead: "arrow" };
// @ts-expect-error `stroke` alias was removed
const _noStroke: GeoProps = { stroke: "dashed" };
// @ts-expect-error highlight has no dash prop
const _noHighlightDash: HighlightProps = { dash: "dashed" };
// @ts-expect-error notes have no `textAlign`
const _noNoteAlign: NoteProps = { textAlign: "end" };
// @ts-expect-error notes have no `autoSize`
const _noNoteAutoSize: NoteProps = { autoSize: true };
// @ts-expect-error notes have no `w`
const _noNoteW: NoteProps = { w: 100 };
// @ts-expect-error notes have no `h`
const _noNoteH: NoteProps = { h: 100 };
// @ts-expect-error lines have no `w`
const _noLineW: LineProps = { w: 100 };
// @ts-expect-error lines have no `h`
const _noLineH: LineProps = { h: 100 };

export {};
