/**
 * One authoritative intent record per logical shape, from the moment the canvas
 * starts a user edit until source agrees with it. The record holds the desired
 * existence, the latest snapshot, the parent and terminal *identities*, and a
 * monotonic edit sequence. Identities are source locators or other intent
 * records, never live tldraw parents or bindings: HMR may replace or delete the
 * canvas instance at any time, and the intent must survive that.
 */
import type { TLShape, TLShapeId } from "tldraw";
import type { PatchProps, SolidrawSource } from "./design-bridge.ts";

/** A locator in one file revision, plus the stable canvas key it belongs to. */
export type AdoptedSource = SolidrawSource & { key: string; tag: string; revision: string };

export type Terminal = "start" | "end";
export const TERMINALS: readonly Terminal[] = ["start", "end"];

/** A logical element: an existing source element or an insert still in flight. */
export type ShapeRef =
  | { kind: "source"; source: AdoptedSource; shapeId?: TLShapeId }
  | { kind: "provisional"; key: string; shapeId?: TLShapeId };

/** A logical parent: a container source, a page, an in-flight container, or an unmanaged group. */
export type ParentRef =
  | ShapeRef
  | { kind: "page"; file: string }
  | { kind: "unmanaged"; id: TLShapeId };

export type TerminalDesire =
  | { kind: "point"; x: number; y: number }
  | { kind: "target"; ref: ShapeRef };

export type ShapeIntent = {
  /** Stable key: `src:<file>#<stableId>` or `prov:<uuid>`. Survives shape-id replacement. */
  key: string;
  /** Monotonic edit sequence; a newer record wins when identities merge. */
  seq: number;
  /** The tldraw instance currently representing this element. */
  shapeId: TLShapeId;
  /** Latest desired snapshot; authoritative for replay. */
  shape: TLShape;
  /** Desired patch props (the source props the user wants). */
  desired: PatchProps;
  file: string;
  tag: string;
  /** Props source last agreed with (or the insert props while pending). */
  base: PatchProps;
  /** Desired existence in source. */
  exists: boolean;
  /** Source identity once adopted; absent while the insert is pending or in flight. */
  source?: AdoptedSource;
  state: "pending" | "inserted" | "adopted";
  /** Parent identity the source last agreed with. */
  fromParent: ParentRef;
  /** Parent the user wants now. */
  parent: ParentRef;
  parentDirty: boolean;
  /** Absolute terminal desires; a free endpoint is a point. */
  terminals: Partial<Record<Terminal, TerminalDesire>>;
  terminalDirty: Set<Terminal>;
};

export type OrderIntent = {
  seq: number;
  parent: ParentRef;
  /** Order before the user's edit, for deciding whether anything changed. */
  before: ShapeRef[];
  /** Order the user asked for. */
  members: ShapeRef[];
};

export function sourceRef(source: AdoptedSource, shapeId?: TLShapeId): ShapeRef {
  return { kind: "source", source, shapeId };
}

export function refKey(ref: ShapeRef): string {
  return ref.kind === "source" ? `src:${ref.source.key}` : ref.key;
}

export function parentKey(parent: ParentRef): string {
  if (parent.kind === "page") return `page:${parent.file}`;
  if (parent.kind === "unmanaged") return `unmanaged:${parent.id}`;
  return refKey(parent);
}

export function sameParent(a: ParentRef, b: ParentRef): boolean {
  return parentKey(a) === parentKey(b);
}

export function sameRef(a: ShapeRef, b: ShapeRef): boolean {
  return refKey(a) === refKey(b);
}

/** Same desire, compared by identity rather than object reference. */
export function sameTerminal(a: TerminalDesire | undefined, b: TerminalDesire | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "point" && b.kind === "point") return a.x === b.x && a.y === b.y;
  if (a.kind === "target" && b.kind === "target") return sameRef(a.ref, b.ref);
  return false;
}

/** A page-parent source from a locator that may not carry a key yet. */
export function adoptedSource(source: SolidrawSource): AdoptedSource {
  return {
    key: source.key ?? `${source.file}#${source.stableId}`,
    file: source.file,
    stableId: source.stableId,
    line: source.line,
    column: source.column,
    tag: source.tag ?? "__root__",
    revision: source.revision ?? "",
  };
}
