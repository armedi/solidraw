/** Parse JSX layout props into the solver's pure declarations. */
import type { FlowAlign, FlowDirection, FlowJustify, FlowPadding, FlowSpec, SizeDecl } from "./types.ts";

const finiteNonNegative = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : 0);

export function parseSizeDecl(raw: unknown, fallback: SizeDecl = { kind: "hug", explicit: false }): SizeDecl {
  if (raw === "fill") return { kind: "fill" };
  if (raw === "hug") return { kind: "hug", explicit: true };
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? { kind: "fixed", value: finiteNonNegative(raw) }
      : fallback;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "fill" || trimmed === "hug") return parseSizeDecl(trimmed, fallback);
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) {
      return { kind: "fixed", value: finiteNonNegative(Number(trimmed)) };
    }
  }
  return fallback;
}

export function parseSizeValue(raw: unknown): number | "fill" | "hug" | undefined {
  const decl = parseSizeDecl(raw);
  if (decl.kind === "fixed") return decl.value;
  if (decl.kind === "fill") return "fill";
  return raw === "hug" ? "hug" : undefined;
}

export function parsePadding(raw: unknown): FlowPadding {
  if (typeof raw === "number") {
    const n = finiteNonNegative(raw);
    return { top: n, right: n, bottom: n, left: n };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 2) {
      const vertical = finiteNonNegative(Number(raw[0]));
      const horizontal = finiteNonNegative(Number(raw[1]));
      return { top: vertical, right: horizontal, bottom: vertical, left: horizontal };
    }
    if (raw.length === 4) {
      return {
        top: finiteNonNegative(Number(raw[0])),
        right: finiteNonNegative(Number(raw[1])),
        bottom: finiteNonNegative(Number(raw[2])),
        left: finiteNonNegative(Number(raw[3])),
      };
    }
  }
  return { top: 0, right: 0, bottom: 0, left: 0 };
}

export function parseGap(raw: unknown): number {
  const n = Number(raw);
  return raw == null || !Number.isFinite(n) ? 0 : Math.max(0, n);
}

export function parseDirection(raw: unknown): FlowDirection | undefined {
  return raw === "row" || raw === "column" ? raw : undefined;
}

export function parseAlign(raw: unknown): FlowAlign {
  return raw === "middle" || raw === "end" ? raw : "start";
}

export function parseJustify(raw: unknown): FlowJustify {
  return raw === "middle" || raw === "end" || raw === "space-between" ? raw : "start";
}

/**
 * Flow spec for a JSX node, or null for freeform/leaf nodes.
 * `<stack>` always flows (default column); `<frame>` opts in with direction.
 */
export function parseFlowSpec(tag: string, props: Record<string, unknown>): FlowSpec | null {
  const t = tag.toLowerCase();
  const direction = parseDirection(props.direction);
  let flowDirection: FlowDirection;
  if (t === "stack") {
    flowDirection = direction ?? "column";
  } else if (t === "frame" && direction) {
    flowDirection = direction;
  } else {
    return null;
  }
  return {
    direction: flowDirection,
    gap: parseGap(props.gap),
    padding: parsePadding(props.padding),
    align: parseAlign(props.align),
    justify: parseJustify(props.justify),
  };
}
