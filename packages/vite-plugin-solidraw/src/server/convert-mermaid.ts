import * as t from "@babel/types";
import path from "node:path";
import type { ApiContext } from "./api.ts";
import { resolveInRoot } from "./api.ts";
import { CONTAINER_TAGS, LAYOUT_TAGS } from "../shared/shapes.ts";
import { isEventHandlerProp } from "../shared/event-props.ts";
import { commitSource, enqueue, readSerialized } from "./file-store.ts";
import { computeStructuralIds } from "./ids.ts";
import { equalJsx } from "./jsx-equality.ts";
import { analyzeMermaid, mermaidCssOf, type BlockReason, type MermaidLocator } from "./mermaid-eligibility.ts";
import { literalText } from "./patch-jsx.ts";
import { jsxTextChild } from "./jsx-text.ts";
import { parseModule } from "./source-tag.ts";

export type ConvertedNode = {
  tag: string;
  props: Record<string, unknown>;
  children?: ConvertedNode[];
  /** Plain label content, serialized as JSX children (never a `text` prop). */
  text?: string;
};
type Failure<R extends string> = { ok: false; reason: R; error: string };
type Location = { line: number; column: number; stableId: string };
type Located = Location & { element: t.JSXElement; ids: string[] };
export type CheckMermaidResult = { ok: true; source: string } | Failure<BlockReason>;
export type ConvertMermaidResult = { ok: true; txId: string; written: boolean; ids: string[] } & Location | Failure<BlockReason | "stale" | "invalid" | "write-failed">;
export type MermaidHistoryResult = { ok: true; written: boolean; ids?: string[] } & Location | Failure<"unknown-transaction" | "diverged" | "write-failed">;
export type MermaidStatusResult = { ok: true; state: "unknown" | "converted" | "original" | "diverged"; line?: number; column?: number; stableId?: string; ids?: string[] };
type ConvertRequest = MermaidLocator & { txId: string; expectedSource: string; expectedCss?: string; children: ConvertedNode[] };
type Transaction = {
  file: string; original: string; replacement: string; stableId: string;
  originalElement: t.JSXElement; replacementElement: t.JSXElement;
  generated: Set<t.Node>; bytes: number;
};

// Per project, oldest-first eviction: at most 128 transactions / 32 MiB of
// source snapshots. Evicted transactions explicitly become "unknown".
const registries = new Map<string, Map<string, Transaction>>();
const MAX_TRANSACTIONS = 128;
const MAX_REGISTRY_BYTES = 32 * 1024 * 1024;
// Request limits include the generated outer group: 5,000 nodes, depth 64,
// 1 MiB JSON and 1 MiB serialized JSX. JSON data depth is limited to 64 too.
const MAX_NODES = 5_000;
const MAX_BYTES = 1024 * 1024;

function registry(ctx: ApiContext) {
  let map = registries.get(ctx.root);
  if (!map) registries.set(ctx.root, map = new Map());
  return map;
}

function remember(map: Map<string, Transaction>, txId: string, tx: Transaction) {
  map.set(txId, tx);
  let bytes = [...map.values()].reduce((n, entry) => n + entry.bytes, 0);
  while (map.size > MAX_TRANSACTIONS || bytes > MAX_REGISTRY_BYTES) {
    const key = map.keys().next().value!;
    bytes -= map.get(key)!.bytes;
    map.delete(key);
  }
}

function failure<R extends string>(reason: R, error: string): Failure<R> { return { ok: false, reason, error }; }
const diverged = () => failure("diverged", "The converted shapes or original diagram were changed; undo those changes first, then retry this conversion history action.");
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const location = (found: Located): Location => ({ line: found.line, column: found.column, stableId: found.stableId });

function notifyWrite(ctx: ApiContext, file: string, written: boolean) {
  if (!written) return;
  try { ctx.onWrite?.(file); } catch (e) {
    // The rename already succeeded. A notification failure must not be
    // reported as an atomic-write failure or hide the committed transaction.
    ctx.log(`[solidraw] source written, but write notification failed: ${errorText(e)}`);
  }
}

function generatedElements(group: t.JSXElement): t.JSXElement[] {
  const out: t.JSXElement[] = [];
  for (const child of group.children) if (t.isJSXElement(child)) out.push(child, ...generatedElements(child));
  return out;
}

function locate(ast: t.File, element: t.JSXElement): Located {
  const entries = computeStructuralIds(ast as never).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id }));
  const id = new Map(entries.map((entry) => [entry.node, entry.id]));
  const start = element.openingElement.loc!.start;
  return { element, line: start.line, column: start.column, stableId: id.get(element)!, ids: [element, ...generatedElements(element)].map((node) => id.get(node)!) };
}

function match(text: string, tx: Transaction, state: "original" | "converted"): Located | undefined {
  const ast = parseModule(text);
  const entries = computeStructuralIds(ast as never).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id }));
  const expected = state === "converted" ? tx.replacementElement : tx.originalElement;
  const refs = state === "converted" ? tx.generated : undefined;
  const equal = (element: t.JSXElement) => equalJsx(element, expected, refs);
  const atId = entries.find((entry) => entry.id === tx.stableId)?.node as t.JSXElement | undefined;
  if (atId && equal(atId)) return locate(ast, atId);
  const matches = entries.filter((entry) => equal(entry.node as t.JSXElement));
  return matches.length === 1 ? locate(ast, matches[0].node as t.JSXElement) : undefined;
}

function stateOf(text: string, tx: Transaction): { state: "original" | "converted"; found: Located } | { state: "diverged" } {
  try {
    const converted = match(text, tx, "converted");
    if (converted) return { state: "converted", found: converted };
    const original = match(text, tx, "original");
    if (original) return { state: "original", found: original };
  } catch { /* An externally edited, invalid file has diverged too. */ }
  return { state: "diverged" };
}

function validateChildren(children: unknown): string | undefined {
  let nodes = 1;
  const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  const json = (value: unknown, depth: number): boolean => depth <= 64 && (
    typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((v) => json(v, depth + 1))) ||
    (plain(value) && Object.values(value).every((v) => json(v, depth + 1))));
  function valid(node: unknown, depth: number): boolean {
    if (++nodes > MAX_NODES || depth > 64 || !plain(node)) return false;
    if (typeof node.tag !== "string" || !LAYOUT_TAGS.has(node.tag) || node.tag === "mermaid" || !plain(node.props)) return false;
    if (Object.keys(node).some((key) => !["tag", "props", "children", "text"].includes(key))) return false;
    if (node.text !== undefined && (typeof node.text !== "string" || node.tag !== "text")) return false;
    if (node.text !== undefined && node.children !== undefined) return false;
    if (!Object.entries(node.props).every(([key, value]) => /^[A-Za-z_$][\w$]*$/.test(key) && key !== "text" && !/^on/i.test(key) && !isEventHandlerProp(key) && !["ref", "children"].includes(key) && !key.startsWith("data-solidraw-") && json(value, 0))) return false;
    if (node.children !== undefined && (!Array.isArray(node.children) || !CONTAINER_TAGS.has(node.tag))) return false;
    if (node.tag === "group" && (!Array.isArray(node.children) || node.children.length < 2)) return false;
    return !node.children || (node.children as unknown[]).every((n) => valid(n, depth + 1));
  }
  try {
    if (!Array.isArray(children) || children.length < 2 || !children.every((n) => valid(n, 1))) return "Generated shapes must be literal native shapes, with at least two children per group, no handlers, refs, or computed values (maximum 5,000 nodes and depth 64).";
    if (Buffer.byteLength(JSON.stringify(children)) > MAX_BYTES) return "Generated shapes exceed the 1 MiB conversion size limit.";
  } catch { return "Generated shapes must contain only finite JSON literal data."; }
  return undefined;
}

function serializeNode(node: ConvertedNode, indent: string): string {
  const attrs = Object.entries(node.props).map(([name, value]) => {
    // The canvas rounds arrow terminals / line points as well as scalar props.
    if (["start", "end", "points"].includes(name) && value && typeof value === "object") {
      value = JSON.parse(JSON.stringify(value, (key, v) => ["x", "y"].includes(key) && typeof v === "number" && Number.isFinite(v * 100) ? Math.round(v * 100) / 100 : v));
    }
    // ConvertedNode strings are VALUES, never canvas bridge encodings such as
    // "@ref:identifier" or JSON-in-a-string. Do not interpret them as code.
    const prop = typeof value === "string" && ["start", "end", "points", "segments", "richText"].includes(name) ? "" : name;
    return `${name}=${literalText(prop, value, true)}`;
  });
  const head = `<${node.tag}${attrs.length ? " " + attrs.join(" ") : ""}`;
  if (node.text !== undefined) return indent + head + ">" + jsxTextChild(node.text) + `</${node.tag}>`;
  if (!node.children?.length) return indent + head + " />";
  return indent + head + ">\n" + node.children.map((n) => serializeNode(n, indent + "  ")).join("\n") + `\n${indent}</${node.tag}>`;
}

export async function checkMermaidConvertible(ctx: ApiContext, req: MermaidLocator): Promise<CheckMermaidResult> {
  try {
    const full = resolveInRoot(ctx.root, req.file);
    const result = analyzeMermaid(ctx, full, await readSerialized(full), req);
    return result.ok ? { ok: true, source: result.source } : result;
  } catch (e) { return failure("not-found", errorText(e)); }
}

export async function convertMermaidToShapes(ctx: ApiContext, req: ConvertRequest): Promise<ConvertMermaidResult> {
  if (typeof req.txId !== "string" || !req.txId.trim() || req.txId.length > 128) return failure("invalid", "Supply a client-generated transaction id of at most 128 characters.");
  // Serialize the same transaction even if a retried request names another
  // file. Inside that queue, all disk reads / edits use the per-file queue.
  return enqueue(`\0mermaid-conversion\0${ctx.root}\0${req.txId}`, async () => {
    try {
      const full = resolveInRoot(ctx.root, req.file);
      const map = registry(ctx);
      let tx = map.get(req.txId);
      if (tx) {
        if (tx.file !== full) return failure("invalid", "This transaction id already belongs to another file; create a new transaction id.");
        const current = stateOf(await readSerialized(full), tx);
        if (current.state === "converted") return { ok: true, txId: req.txId, written: false, ...location(current.found), ids: current.found.ids };
        return failure("stale", "This conversion transaction no longer holds the recorded replacement; use Redo or start a new conversion.");
      }
      let reason: BlockReason | "stale" | "invalid" | "write-failed" = "write-failed";
      let found: Located | undefined;
      const result = await commitSource(full, (text) => {
        const checked = analyzeMermaid(ctx, full, text, req);
        if (!checked.ok) { reason = checked.reason; return checked; }
        if (checked.source !== req.expectedSource) { reason = "stale"; return failure("stale", "The diagram source changed; wait for the displayed diagram to update, then convert again."); }
        const invalid = validateChildren(req.children);
        if (invalid) { reason = "invalid"; return failure("invalid", invalid); }
        const el = checked.element;
        // The displayed result does not change when only `css` edits, so the
        // client's source check alone can accept stale paint. Reject a literal
        // css edit here; computed css is unverifiable and keeps the client-side
        // displayed-snapshot check.
        if (req.expectedCss !== undefined) {
          const actualCss = mermaidCssOf(el);
          if (actualCss !== undefined && actualCss !== req.expectedCss) {
            reason = "stale";
            return failure("stale", "The diagram's CSS changed; wait for the displayed diagram to update, then convert again.");
          }
        }
        const indent = text.slice(text.lastIndexOf("\n", el.start! - 1) + 1, el.start!).match(/^[ \t]*/)![0];
        // Preserve every retained attribute's exact bytes, including whitespace
        // before it, while removing the Mermaid-only attributes and their trivia.
        // `css` is baked into the generated shapes, so it must not move to the
        // `<group>` as an unknown prop.
        let attrs = "", cursor = el.openingElement.name.end!;
        for (const attr of el.openingElement.attributes) {
          if (t.isJSXAttribute(attr) && !(t.isJSXIdentifier(attr.name) && ["code", "source", "css"].includes(attr.name.name))) attrs += text.slice(cursor, attr.end!);
          cursor = attr.end!;
        }
        const replacement = `<group${attrs}>\n${req.children.map((node) => serializeNode(node, indent + "  ")).join("\n")}\n${indent}</group>`;
        if (Buffer.byteLength(replacement) > MAX_BYTES) { reason = "invalid"; return failure("invalid", "Generated JSX exceeds the 1 MiB conversion size limit."); }
        const content = text.slice(0, el.start!) + replacement + text.slice(el.end!);
        const ast = parseModule(content);
        const group = computeStructuralIds(ast as never).find((entry) => entry.node.start === el.start)?.node as t.JSXElement | undefined;
        if (!group || !t.isJSXIdentifier(group.openingElement.name, { name: "group" })) throw new Error("Generated group could not be located.");
        found = locate(ast, group);
        if (found.stableId !== checked.stableId || found.ids.some((id) => !id)) throw new Error("Conversion would change the diagram's structural id.");
        const original = text.slice(el.start!, el.end!);
        tx = { file: full, original, replacement, stableId: checked.stableId, originalElement: el, replacementElement: group, generated: new Set(generatedElements(group)), bytes: Buffer.byteLength(original) + Buffer.byteLength(replacement) };
        if (tx.bytes > MAX_REGISTRY_BYTES) { reason = "invalid"; return failure("invalid", "This diagram exceeds the conversion history size limit."); }
        // The one replacement this write makes, so a canvas batch whose
        // locators predate it can be mapped across it (source-batch.ts).
        return { ok: true, content, replacement: { start: el.start!, oldLength: el.end! - el.start!, newLength: replacement.length } };
      }, ctx.log);
      if (!result.ok) return failure(reason, result.error);
      remember(map, req.txId, tx!); // Only publish history after the atomic rename.
      notifyWrite(ctx, full, result.written);
      return { ok: true, txId: req.txId, written: result.written, ...location(found!), ids: found!.ids };
    } catch (e) { return failure("write-failed", errorText(e)); }
  });
}

export async function changeMermaidConversion(ctx: ApiContext, txId: string, target: "original" | "converted"): Promise<MermaidHistoryResult> {
  return enqueue(`\0mermaid-conversion\0${ctx.root}\0${txId}`, async () => {
    const tx = registry(ctx).get(txId);
    if (!tx) return failure("unknown-transaction", "Conversion history is no longer available (the server may have restarted); reload the page before editing.");
    try {
      const full = resolveInRoot(ctx.root, path.relative(ctx.root, tx.file));
      let reason: "diverged" | "write-failed" = "write-failed";
      let found: Located | undefined;
      const result = await commitSource(full, (text) => {
        const current = stateOf(text, tx);
        if (current.state === "diverged") { reason = "diverged"; return diverged(); }
        if (current.state === target) { found = current.found; return { ok: true, content: text }; }
        const el = current.found.element;
        const replacement = target === "original" ? tx.original : tx.replacement;
        const content = text.slice(0, el.start!) + replacement + text.slice(el.end!);
        const ast = parseModule(content);
        const restored = computeStructuralIds(ast as never).find((entry) => entry.node.start === el.start)?.node as t.JSXElement | undefined;
        if (!restored) throw new Error("Restored conversion element could not be located.");
        found = locate(ast, restored);
        return { ok: true, content, replacement: { start: el.start!, oldLength: el.end! - el.start!, newLength: replacement.length } };
      }, ctx.log);
      if (!result.ok) return failure(reason, result.error);
      notifyWrite(ctx, full, result.written);
      return { ok: true, written: result.written, ...location(found!), ...(target === "converted" ? { ids: found!.ids } : {}) };
    } catch (e) { return failure("write-failed", errorText(e)); }
  });
}

export async function mermaidConversionStatus(ctx: ApiContext, txId: string): Promise<MermaidStatusResult> {
  return enqueue(`\0mermaid-conversion\0${ctx.root}\0${txId}`, async () => {
    const tx = registry(ctx).get(txId);
    if (!tx) return { ok: true, state: "unknown" };
    try {
      const full = resolveInRoot(ctx.root, path.relative(ctx.root, tx.file));
      const current = stateOf(await readSerialized(full), tx);
      if (current.state === "diverged") return { ok: true, state: "diverged" };
      return { ok: true, state: current.state, ...location(current.found), ...(current.state === "converted" ? { ids: current.found.ids } : {}) };
    } catch { return { ok: true, state: "diverged" }; }
  });
}
