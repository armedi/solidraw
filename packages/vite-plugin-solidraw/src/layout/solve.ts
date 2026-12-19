/**
 * Deterministic two-pass Auto Layout solver.
 *
 * Width is resolved downward first (fixed sizes, equal main-axis fill splits,
 * and cross-axis fill), then heights are resolved using the resolved widths
 * (so wrapped text and tables measure correctly), then positions are placed.
 * Hug sizes are computed bottom-up without ever consulting an ancestor, which
 * makes the fill-inside-hug rule acyclic: a fill child fills to the widest or
 * tallest non-fill intrinsic sibling, or falls back to hugging itself when
 * every child is fill.
 */
import type {
  FlowAlign,
  FlowPadding,
  FlowSpec,
  LayoutMeasurer,
  LayoutNode,
  LayoutResult,
  ResolvedBox,
  SizeDecl,
} from "./types.ts";

const clean = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
const declFixed = (decl: SizeDecl): number | undefined =>
  decl.kind === "fixed" ? clean(decl.value) : undefined;

function declW(node: LayoutNode): SizeDecl {
  if (node.canSet?.w === false) return { kind: "hug", explicit: false };
  return node.w;
}

function declH(node: LayoutNode): SizeDecl {
  if (node.canSet?.h === false) return { kind: "hug", explicit: false };
  return node.h;
}

function participates(node: LayoutNode): boolean {
  return node.inFlow && !node.overlay;
}

function flowKids(node: LayoutNode): LayoutNode[] {
  return node.children.filter(participates);
}

function nonFlowKids(node: LayoutNode): LayoutNode[] {
  return node.children.filter((child) => !participates(child));
}

function paddingEnd(padding: FlowPadding, direction: "row" | "column"): number {
  return direction === "row" ? padding.right : padding.bottom;
}

function paddingCrossStart(padding: FlowPadding, direction: "row" | "column"): number {
  return direction === "row" ? padding.top : padding.left;
}

function paddingCrossEnd(padding: FlowPadding, direction: "row" | "column"): number {
  return direction === "row" ? padding.bottom : padding.right;
}

type PassState = {
  measurer: LayoutMeasurer;
  width: WeakMap<LayoutNode, number>;
  widthHug: WeakMap<LayoutNode, boolean>;
  height: WeakMap<LayoutNode, number>;
  heightHug: WeakMap<LayoutNode, boolean>;
  intrinsicW: WeakMap<LayoutNode, number>;
  hugH: WeakMap<LayoutNode, number>;
};

/** Natural (hug) width, ignoring this node's own width declaration. */
function intrinsicWidth(node: LayoutNode, state: PassState): number {
  const cached = state.intrinsicW.get(node);
  if (cached !== undefined) return cached;
  let value: number;
  if (!node.flow) {
    value = clean(state.measurer.naturalWidth(node.id));
  } else {
    const flow = node.flow;
    const pad = flow.padding;
    const kids = flowKids(node);
    let content = 0;
    if (kids.length > 0) {
      const nonFill = kids.filter((kid) => declW(kid).kind !== "fill");
      const fills = kids.filter((kid) => declW(kid).kind === "fill");
      const basis = (kid: LayoutNode) => {
        const fixed = declFixed(declW(kid));
        return fixed !== undefined ? fixed : intrinsicWidth(kid, state);
      };
      const maxNF = nonFill.length ? Math.max(...nonFill.map(basis)) : undefined;
      if (flow.direction === "row") {
        let sum = 0;
        for (const kid of kids) {
          if (declW(kid).kind === "fill") sum += maxNF ?? intrinsicWidth(kid, state);
          else sum += basis(kid);
        }
        content = sum + flow.gap * Math.max(0, kids.length - 1);
      } else if (nonFill.length > 0) {
        content = maxNF!;
      } else {
        content = Math.max(0, ...fills.map((kid) => intrinsicWidth(kid, state)));
      }
    }
    value = clean(pad.left + pad.right + content);
  }
  state.intrinsicW.set(node, value);
  return value;
}

/** Natural (hug) height at the node's resolved width, ignoring its own height declaration. */
function hugHeight(node: LayoutNode, state: PassState): number {
  const cached = state.hugH.get(node);
  if (cached !== undefined) return cached;
  let value: number;
  if (!node.flow) {
    const width = state.width.get(node) ?? intrinsicWidth(node, state);
    value = clean(state.measurer.heightAt(node.id, width));
  } else {
    const flow = node.flow;
    const pad = flow.padding;
    const kids = flowKids(node);
    let content = 0;
    if (kids.length > 0) {
      const nonFill = kids.filter((kid) => declH(kid).kind !== "fill");
      const fills = kids.filter((kid) => declH(kid).kind === "fill");
      const basis = (kid: LayoutNode) => {
        const fixed = declFixed(declH(kid));
        return fixed !== undefined ? fixed : hugHeight(kid, state);
      };
      const maxNF = nonFill.length ? Math.max(...nonFill.map(basis)) : undefined;
      if (flow.direction === "column") {
        let sum = 0;
        for (const kid of kids) {
          if (declH(kid).kind === "fill") sum += maxNF ?? hugHeight(kid, state);
          else sum += basis(kid);
        }
        content = sum + flow.gap * Math.max(0, kids.length - 1);
      } else if (nonFill.length > 0) {
        content = maxNF!;
      } else {
        content = Math.max(0, ...fills.map((kid) => hugHeight(kid, state)));
      }
    }
    value = clean(pad.top + pad.bottom + content);
  }
  state.hugH.set(node, value);
  return value;
}

function resolveWidths(node: LayoutNode, width: number, widthIsHug: boolean, state: PassState): void {
  const w = clean(width);
  state.width.set(node, w);
  state.widthHug.set(node, widthIsHug);
  if (!node.flow) return;

  const flow = node.flow;
  const kids = flowKids(node);
  const innerW = clean(w - flow.padding.left - flow.padding.right);
  const nonFill = kids.filter((kid) => declW(kid).kind !== "fill");
  const fills = kids.filter((kid) => declW(kid).kind === "fill");
  const bases = new Map<LayoutNode, number>();
  for (const kid of nonFill) {
    const fixed = declFixed(declW(kid));
    bases.set(kid, fixed !== undefined ? fixed : intrinsicWidth(kid, state));
  }
  const maxNF = nonFill.length ? Math.max(...bases.values()) : undefined;

  const assigned = new Map<LayoutNode, { width: number; hug: boolean }>();
  for (const kid of nonFill) {
    assigned.set(kid, { width: bases.get(kid)!, hug: declW(kid).kind === "hug" });
  }
  if (fills.length > 0) {
    if (widthIsHug) {
      for (const kid of fills) {
        if (nonFill.length > 0) assigned.set(kid, { width: maxNF!, hug: false });
        else assigned.set(kid, { width: intrinsicWidth(kid, state), hug: true });
      }
    } else if (flow.direction === "column") {
      for (const kid of fills) assigned.set(kid, { width: innerW, hug: false });
    } else {
      const gapTotal = flow.gap * Math.max(0, kids.length - 1);
      const sumNon = [...bases.values()].reduce((a, b) => a + b, 0);
      const fillW = Math.max(0, (innerW - sumNon - gapTotal) / fills.length);
      for (const kid of fills) assigned.set(kid, { width: fillW, hug: false });
    }
  }

  for (const child of node.children) {
    if (participates(child)) {
      const a = assigned.get(child) ?? { width: intrinsicWidth(child, state), hug: true };
      resolveWidths(child, a.width, a.hug, state);
    } else {
      const fixed = declFixed(declW(child));
      const detachedW = fixed !== undefined ? fixed : intrinsicWidth(child, state);
      resolveWidths(child, detachedW, fixed === undefined, state);
    }
  }
}

function resolveHeights(node: LayoutNode, height: number, heightIsHug: boolean, state: PassState): void {
  const h = clean(height);
  state.height.set(node, h);
  state.heightHug.set(node, heightIsHug);
  if (!node.flow) return;

  const flow = node.flow;
  const kids = flowKids(node);
  const innerH = clean(h - flow.padding.top - flow.padding.bottom);
  const nonFill = kids.filter((kid) => declH(kid).kind !== "fill");
  const fills = kids.filter((kid) => declH(kid).kind === "fill");
  const bases = new Map<LayoutNode, number>();
  for (const kid of nonFill) {
    const fixed = declFixed(declH(kid));
    bases.set(kid, fixed !== undefined ? fixed : hugHeight(kid, state));
  }
  const maxNF = nonFill.length ? Math.max(...bases.values()) : undefined;

  const assigned = new Map<LayoutNode, { height: number; hug: boolean }>();
  for (const kid of nonFill) {
    assigned.set(kid, { height: bases.get(kid)!, hug: declH(kid).kind === "hug" });
  }
  if (fills.length > 0) {
    if (heightIsHug) {
      for (const kid of fills) {
        if (nonFill.length > 0) assigned.set(kid, { height: maxNF!, hug: false });
        else assigned.set(kid, { height: hugHeight(kid, state), hug: true });
      }
    } else if (flow.direction === "row") {
      for (const kid of fills) assigned.set(kid, { height: innerH, hug: false });
    } else {
      const gapTotal = flow.gap * Math.max(0, kids.length - 1);
      const sumNon = [...bases.values()].reduce((a, b) => a + b, 0);
      const fillH = Math.max(0, (innerH - sumNon - gapTotal) / fills.length);
      for (const kid of fills) assigned.set(kid, { height: fillH, hug: false });
    }
  }

  for (const child of node.children) {
    if (participates(child)) {
      const a = assigned.get(child) ?? { height: hugHeight(child, state), hug: true };
      resolveHeights(child, a.height, a.hug, state);
    } else {
      const fixed = declFixed(declH(child));
      const detachedH = fixed !== undefined ? fixed : hugHeight(child, state);
      resolveHeights(child, detachedH, fixed === undefined, state);
    }
  }
}

function alignOffset(align: FlowAlign, innerCross: number, childCross: number): number {
  const free = innerCross - childCross;
  if (align === "middle") return Math.max(0, free / 2);
  if (align === "end") return free > 0 ? free : 0;
  return 0;
}

function placeNode(node: LayoutNode, x: number, y: number, state: PassState, out: LayoutResult): void {
  const w = state.width.get(node) ?? 0;
  const h = state.height.get(node) ?? 0;
  out.set(node.id, { x: cleanCoord(x), y: cleanCoord(y), w, h });
  if (!node.flow) return;

  const flow = node.flow;
  const pad = flow.padding;
  const kids = flowKids(node);
  const innerMain = clean(
    (flow.direction === "row" ? w - pad.left - pad.right : h - pad.top - pad.bottom),
  );
  const innerCross = clean(
    (flow.direction === "row" ? h - pad.top - pad.bottom : w - pad.left - pad.right),
  );
  const mainSize = (kid: LayoutNode) =>
    flow.direction === "row" ? (state.width.get(kid) ?? 0) : (state.height.get(kid) ?? 0);
  const crossSize = (kid: LayoutNode) =>
    flow.direction === "row" ? (state.height.get(kid) ?? 0) : (state.width.get(kid) ?? 0);

  const sizesSum = kids.reduce((sum, kid) => sum + mainSize(kid), 0);
  const gapTotal = flow.gap * Math.max(0, kids.length - 1);
  const free = innerMain - sizesSum - gapTotal;
  let offset = 0;
  let spacing = flow.gap;
  if (flow.justify === "space-between") {
    if (kids.length >= 2) {
      spacing = Math.max(0, (innerMain - sizesSum) / (kids.length - 1));
    }
  } else if (free > 0) {
    if (flow.justify === "middle") offset = free / 2;
    else if (flow.justify === "end") offset = free;
  }

  let cursor = offset;
  for (const kid of kids) {
    const main = mainSize(kid);
    const cross = crossSize(kid);
    const crossOffset = alignOffset(flow.align, innerCross, cross);
    const kx = flow.direction === "row" ? pad.left + cursor : pad.left + crossOffset;
    const ky = flow.direction === "row" ? pad.top + crossOffset : pad.top + cursor;
    placeNode(kid, kx, ky, state, out);
    cursor += main + spacing;
  }
  // Keep the end padding position referenced so a future padding operator can
  // use it without changing the algorithm's structure.
  void paddingEnd(pad, flow.direction);
  void paddingCrossEnd(pad, flow.direction);

  for (const kid of nonFlowKids(node)) {
    const kx = typeof kid.x === "number" && Number.isFinite(kid.x) ? kid.x : 0;
    const ky = typeof kid.y === "number" && Number.isFinite(kid.y) ? kid.y : 0;
    placeNode(kid, kx, ky, state, out);
  }
}

function cleanCoord(n: number): number {
  return Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : 0;
}

function stateFor(measurer: LayoutMeasurer): PassState {
  return {
    measurer,
    width: new WeakMap(),
    widthHug: new WeakMap(),
    height: new WeakMap(),
    heightHug: new WeakMap(),
    intrinsicW: new WeakMap(),
    hugH: new WeakMap(),
  };
}

/** Solve one layout tree (a flow root, or an isolated node) into local boxes. */
export function solveLayout(root: LayoutNode, measurer: LayoutMeasurer): LayoutResult {
  const state = stateFor(measurer);
  const rootWDecl = declW(root);
  const rootFixedW = declFixed(rootWDecl);
  const rootW = rootFixedW !== undefined ? rootFixedW : intrinsicWidth(root, state);
  resolveWidths(root, rootW, rootFixedW === undefined, state);

  const rootHDecl = declH(root);
  const rootFixedH = declFixed(rootHDecl);
  const rootH = rootFixedH !== undefined ? rootFixedH : hugHeight(root, state);
  resolveHeights(root, rootH, rootFixedH === undefined, state);

  const result: LayoutResult = new Map();
  placeNode(root, root.x ?? 0, root.y ?? 0, state, result);
  return result;
}

function cloneNodeWithAttached(node: LayoutNode, targetId: string, found: { value: boolean }): LayoutNode {
  const children = node.children.map((child) => cloneNodeWithAttached(child, targetId, found));
  if (node.id === targetId) {
    found.value = true;
    return { ...node, children, inFlow: true, overlay: false };
  }
  return { ...node, children };
}

/**
 * Where `childId` would sit if its parent's flow re-attached it. Used by the
 * canvas Restore action and the writeback snap rule.
 */
export function slotIfAttached(
  root: LayoutNode,
  childId: string,
  measurer: LayoutMeasurer,
): { x: number; y: number } | undefined {
  const found = { value: false };
  const copy = cloneNodeWithAttached(root, childId, found);
  if (!found.value) return undefined;
  const result = solveLayout(copy, measurer);
  const box = result.get(childId);
  if (!box) return undefined;
  if (copy.id === childId) return { x: cleanCoord(copy.x ?? 0), y: cleanCoord(copy.y ?? 0) };
  return { x: cleanCoord(box.x), y: cleanCoord(box.y) };
}

/** A minimal empty container node helper for parser tests/tools. */
export function flowSpec(options: Partial<FlowSpec> = {}): FlowSpec {
  return {
    direction: options.direction ?? "column",
    gap: options.gap ?? 0,
    padding: options.padding ?? { top: 0, right: 0, bottom: 0, left: 0 },
    align: options.align ?? "start",
    justify: options.justify ?? "start",
  };
}

export type { ResolvedBox };
