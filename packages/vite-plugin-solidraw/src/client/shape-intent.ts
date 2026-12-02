/**
 * One authoritative intent record per logical shape, from the moment the canvas
 * starts a user edit until source agrees with it. Its opaque key never changes.
 * Locators and canvas instances are revision-scoped indexes, not identities.
 * Pending changes are independent {value, seq} fields, not a desired snapshot:
 * neither a scene fold nor an acknowledgement of an older write can erase one.
 */
import type { TLShape, TLShapeId } from "tldraw";
import type { PatchProps, SolidrawSource } from "./design-bridge.ts";

/** A locator in one file revision, plus the stable canvas key it belongs to. */
export type AdoptedSource = SolidrawSource & { key: string; tag: string; revision: string };

export type Terminal = "start" | "end";
export const TERMINALS: readonly Terminal[] = ["start", "end"];

/** All references, including adopted parents and targets, name opaque records. */
export type ShapeRef = { kind: "intent"; key: string };

/** A logical parent: a container source, a page, an in-flight container, or an unmanaged group. */
export type ParentRef =
  | ShapeRef
  | { kind: "page"; file: string }
  | { kind: "unmanaged"; id: TLShapeId };

export type TerminalDesire =
  | { kind: "point"; x: number; y: number }
  | {
      kind: "target";
      ref: ShapeRef;
      /** Non-default TLArrowBindingProps for this terminal. */
      binding?: ArrowBindingValues;
    };

/** The TLArrowBindingProps subset SoliDraw carries through JSX. */
export type ArrowBindingValues = {
  normalizedAnchor: { x: number; y: number };
  isExact: boolean;
  isPrecise: boolean;
  snap: string;
};

export type Change<T> = Readonly<{ value: T; seq: number }>;
export type PropChanges = Record<string, Change<PatchProps[string]>>;

export type ShapeIntent = {
  readonly key: string;
  /** Last instance, used only as a creation template. Not pending user desire.
   * A source-only parent (e.g. a dissolved single-child group) has no instance. */
  shape?: TLShape;
  file: string;
  tag: string;
  /** Props source last agreed with (or the insert props while pending). */
  base: PatchProps;
  props: PropChanges;
  existence?: Change<boolean>;
  /** Source identity once adopted; absent while the insert is pending or in flight. */
  source?: AdoptedSource;
  state: "pending" | "inserted" | "adopted";
  /** Parent identity the source last agreed with. */
  fromParent: ParentRef;
  parent?: Change<ParentRef>;
  baseTerminals: Partial<Record<Terminal, TerminalDesire>>;
  terminals: Partial<Record<Terminal, Change<TerminalDesire>>>;
};

export type OrderIntent = Change<ShapeRef[]> & {
  parent: ParentRef;
};

export function parentKey(parent: ParentRef): string {
  if (parent.kind === "page") return `page:${parent.file}`;
  if (parent.kind === "unmanaged") return `unmanaged:${parent.id}`;
  return parent.key;
}

export function sameParent(a: ParentRef, b: ParentRef): boolean {
  return parentKey(a) === parentKey(b);
}

/** Same desire, compared by identity rather than object reference. */
export function sameTerminal(a: TerminalDesire | undefined, b: TerminalDesire | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "point" && b.kind === "point") return a.x === b.x && a.y === b.y;
  if (a.kind === "target" && b.kind === "target") {
    return a.ref.key === b.ref.key && JSON.stringify(a.binding ?? null) === JSON.stringify(b.binding ?? null);
  }
  return false;
}

/** Retarget a terminal without dropping its binding props. */
export function redirectTerminalDesire(desire: TerminalDesire, oldKey: string, replacement: ShapeRef): TerminalDesire {
  return desire.kind === "target" && desire.ref.key === oldKey ? { ...desire, ref: replacement } : desire;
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

/** Positional locators are meaningful only inside this exact revision. */
export function sourceIndex(source: AdoptedSource): string {
  return `${source.file}\0${source.revision}\0${source.stableId}\0${source.tag}`;
}

export function desiredProps(intent: ShapeIntent): PatchProps {
  return { ...intent.base, ...Object.fromEntries(Object.entries(intent.props).map(([key, change]) => [key, change.value])) };
}

export function exists(intent: ShapeIntent): boolean {
  return intent.existence?.value ?? true;
}
