import { randomUUID } from "node:crypto";
import * as t from "@babel/types";
import type { SourceBatch, SourceBatchResult, SourceLocator, SourceProps } from "../shared/source-batch.ts";
import { LAYOUT_TAGS } from "../shared/shapes.ts";
import { omitEventHandlerProps } from "../shared/event-props.ts";
import { computeStructuralIds, jsxTagName } from "./ids.ts";
import { findJsxElementPath, parseAst, readStringAttr } from "./jsx-locator.ts";
import { commitSource } from "./file-store.ts";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { ensureRefOnElement, patchArrowTerminal } from "./ref-jsx.ts";
import { deleteJsxElement, insertJsxChild, moveJsxToParent, reorderJsxChildrenByKeys, restoreJsxElement, unwrapJsxGroup, wrapJsxChildrenInGroup } from "./jsx-structure.ts";
import { sceneRootJsxNode, SCENE_ROOT_STABLE_ID } from "./scene-root.ts";
import { recallSource, rememberSource, sourceRevision } from "./source-revision.ts";

const containers = new Set(["frame", "group"]);
export function expectSourceTag(source: string, locator: { stableId?: string; line?: number; column?: number }, expected?: string, role: "layout" | "container" | "arrow" | "ref" | "group" = "layout") {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(parsed.error);
  if (locator.stableId === SCENE_ROOT_STABLE_ID) {
    if (role !== "container" || !sceneRootJsxNode(parsed.ast)) throw new Error("Expected a layout element, not the scene root");
    return;
  }
  const node = (findJsxElementPath(parsed.ast, locator) as { node: t.JSXElement } | null)?.node;
  const tag = node && jsxTagName(node as never);
  if (!tag || !LAYOUT_TAGS.has(tag) || expected && tag !== expected || role === "container" && !containers.has(tag) || role === "arrow" && tag !== "arrow" || role === "ref" && tag === "arrow" || role === "group" && tag !== "group") {
    throw new Error(`Tag mismatch: expected ${expected ?? role}, found ${tag ?? "no element"}`);
  }
}

type Edits = { start: number; end: number; text: string }[];
function splice(source: string, edits: Edits) {
  for (const e of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, e.start) + e.text + source.slice(e.end);
  return source;
}
function nodes(source: string) {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(parsed.error);
  return computeStructuralIds(parsed.ast).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id }));
}
function locator(node: t.JSXElement, stableId: string): SourceLocator {
  return { stableId, line: node.loc!.start.line, column: node.loc!.start.column, tag: jsxTagName(node as never)! };
}

/** Handles an operation names; every other element in a batch is context. */
function referencedHandles(batch: SourceBatch): Set<string> {
  const out = new Set<string>();
  for (const op of batch.operations) {
    if ("target" in op) out.add(op.target);
    if ("parent" in op) out.add(op.parent);
    if ("children" in op) for (const c of op.children) out.add(c);
    if (op.method === "patchArrowTerminal" && typeof op.value !== "string") out.add(op.value.ref);
  }
  return out;
}

/** [start, end) of every JSX tag token (opening/closing element or fragment). */
function tagTokens(source: string): Array<[number, number]> {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(parsed.error);
  const out: Array<[number, number]> = [];
  const kinds = new Set(["JSXOpeningElement", "JSXClosingElement", "JSXOpeningFragment", "JSXClosingFragment"]);
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const n of node) walk(n); return; }
    const n = node as { type?: string; start?: number; end?: number } & Record<string, unknown>;
    if (n.type && kinds.has(n.type) && n.start != null && n.end != null) out.push([n.start, n.end]);
    for (const [key, value] of Object.entries(n)) if (key !== "loc" && key !== "tokens" && key !== "comments") walk(value);
  };
  walk(parsed.ast);
  return out;
}
const insideToken = (tokens: Array<[number, number]>, at: number) => tokens.some(([start, end]) => start < at && at < end);

type Accounts = { starts: number[]; length: number };
/**
 * Every minimal single-span account of how `before` became `after`: the span
 * [p, p + length) of `before` was replaced. Normally there is one; next to
 * repeated text there are several (deleting one of two identical siblings can
 * be told as deleting either). Accounts that cut through a tag are artifacts of
 * byte-level matching and are ignored unless no other account exists.
 */
function spanAccounts(before: string, after: string): Accounts {
  const n = Math.min(before.length, after.length);
  let prefix = 0, suffix = 0;
  while (prefix < n && before[prefix] === after[prefix]) prefix++;
  while (suffix < n && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  if (prefix + suffix <= n) return { starts: [prefix], length: before.length - prefix - suffix };
  const length = Math.max(0, before.length - after.length), afterLength = Math.max(0, after.length - before.length);
  const all: number[] = [];
  for (let p = Math.max(0, before.length - length - suffix); p <= Math.min(prefix, before.length - length); p++) all.push(p);
  const tokensBefore = tagTokens(before), tokensAfter = tagTokens(after);
  const clean = all.filter((p) => !insideToken(tokensBefore, p) && !insideToken(tokensBefore, p + length) &&
    !insideToken(tokensAfter, p) && !insideToken(tokensAfter, p + afterLength));
  return { starts: clean.length ? clean : all, length };
}

/** Offset in `after` of an element of `before` that no account touches and all
 * accounts place alike: before every span (same offset), after every span
 * (shifted by the length change), or enclosing every span with both of its
 * tags untouched (same offset). Otherwise its identity is not established. */
function mapElement(node: t.JSXElement, accounts: Accounts, delta: number): number | undefined {
  const first = Math.min(...accounts.starts), last = Math.max(...accounts.starts) + accounts.length;
  const start = node.start!, end = node.end!, closing = node.closingElement;
  if (end <= first) return start;
  if (start >= last) return start + delta;
  if (closing && node.openingElement.end! <= first && closing.start! >= last) return start;
  return undefined;
}

/**
 * Rebase a batch's locators from the revision they were read from onto the
 * current source, across a write the client did not make (an editor save, a
 * conversion, undo or redo). Identity is positional and exact (mapElement), so
 * identical siblings next to an edit stay ambiguous. Context
 * elements that do not map are dropped; a referenced one makes this a conflict.
 */
function rebaseLocators(batch: SourceBatch, before: string, current: string): SourceBatch["elements"] | undefined {
  const old = new Map<string, t.JSXElement[]>();
  for (const { node, id } of nodes(before)) old.set(id, [...(old.get(id) ?? []), node]);
  const byStart = new Map(nodes(current).map((entry) => [entry.node.start!, entry]));
  const accounts = spanAccounts(before, current), delta = current.length - before.length;
  const referenced = referencedHandles(batch);
  const out: SourceBatch["elements"] = {};
  for (const [handle, loc] of Object.entries(batch.elements)) {
    if (loc.stableId === SCENE_ROOT_STABLE_ID) { out[handle] = loc; continue; }
    const candidates = old.get(loc.stableId) ?? [];
    const node = candidates.length === 1 && jsxTagName(candidates[0] as never) === loc.tag ? candidates[0] : undefined;
    const at = node ? mapElement(node, accounts, delta) : undefined;
    const found = at == null ? undefined : byStart.get(at);
    if (found && jsxTagName(found.node as never) === loc.tag) out[handle] = locator(found.node, found.id);
    else if (referenced.has(handle)) return undefined;
  }
  return out;
}

/** All identity is planted in memory after the revision check, before any edit.
 * Existing text-splice patchers can reparse freely: the markers travel with the
 * actual elements through moves/reorders/wraps, including identical siblings.
 * No marker-bearing string is ever handed to the file store or a caller.
 */
export async function commitSourceBatch(fullPath: string, batch: SourceBatch, log: (message: string) => void, onWrite?: (file: string) => void): Promise<SourceBatchResult> {
  let result: SourceBatchResult | undefined;
  const committed = await commitSource(fullPath, (original) => {
    const revision = sourceRevision(original);
    try {
      if (batch.revision !== revision) {
        const before = recallSource(batch.revision);
        const elements = before == null ? undefined : rebaseLocators(batch, before, original);
        if (!elements) {
          result = { ok: false, conflict: true, revision, error: "Source revision changed; wait for the scene to catch up" };
          return { ok: false, error: result.error };
        }
        batch = { ...batch, elements };
      }
      const marker = `data-solidraw-batch-${randomUUID().replaceAll("-", "")}`;
      if (original.includes(marker)) throw new Error("Batch marker collision");
      const parsedOriginal = parseAst(original);
      if (parsedOriginal.error) throw new Error(parsedOriginal.error);
      const initial = computeStructuralIds(parsedOriginal.ast).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id }));
      const identities = new Map<string, string>();
      const marks = new Map(initial.map(({ node }, i) => [node, String(i)]));
      const byId = new Map<string, t.JSXElement[]>();
      for (const { node, id } of initial) byId.set(id, [...(byId.get(id) ?? []), node]);
      // Resolve EVERY input against this one parse before applying any
      // operation (a batch carries every visible locator of the file). A
      // duplicate explicit id is ambiguous, even if tag and content match.
      for (const [handle, loc] of Object.entries(batch.elements)) {
        if (loc.stableId === SCENE_ROOT_STABLE_ID) {
          if (!sceneRootJsxNode(parsedOriginal.ast)) throw new Error("Scene root not found");
          identities.set(handle, SCENE_ROOT_STABLE_ID);
          continue;
        }
        const matches = byId.get(loc.stableId) ?? [];
        if (matches.length !== 1) throw new Error(`Ambiguous or missing locator ${loc.stableId}`);
        const tag = jsxTagName(matches[0] as never);
        if (!tag || !LAYOUT_TAGS.has(tag) || tag !== loc.tag) throw new Error(`Tag mismatch: expected ${loc.tag}, found ${tag ?? "no element"}`);
        identities.set(handle, marks.get(matches[0])!);
      }
      let content = splice(original, initial.map(({ node }) => ({ start: node.openingElement.name.end!, end: node.openingElement.name.end!, text: ` ${marker}="${marks.get(node)}"` })));
      const locate = (handle: string): SourceLocator => {
        const identity = identities.get(handle);
        if (identity === SCENE_ROOT_STABLE_ID) return { stableId: SCENE_ROOT_STABLE_ID, line: 0, column: 0, tag: "__root__" };
        if (identity == null) throw new Error(`Unknown element handle ${handle}`);
        const found = nodes(content).find(({ node }) => readStringAttr(node.openingElement, marker) === identity);
        if (!found) throw new Error(`Element ${handle} was removed earlier in this batch`);
        return locator(found.node, found.id);
      };
      const check = (handle: string, role: Parameters<typeof expectSourceTag>[3]) => {
        const loc = locate(handle);
        expectSourceTag(content, loc, batch.elements[handle]?.tag, role);
        return loc;
      };
      const apply = (r: { ok: boolean; content?: string; error?: string; locked?: boolean }) => {
        if (!r.ok) throw Object.assign(new Error(r.error), { locked: r.locked });
        content = r.content!;
      };
      const patch = (handle: string, props: SourceProps) => {
        for (const [prop, value] of Object.entries(omitEventHandlerProps(props))) {
          if (value == null) continue;
          const l = check(handle, "layout");
          apply(patchJsxAttribute(content, l.line, l.column, prop, value, l.stableId));
        }
      };
      const clean = (text: string, fragment = false): string => {
        const prefix = fragment ? "const removed = (" : "";
        const input = prefix + text + (fragment ? ");" : "");
        const edits: Edits = [];
        for (const { node } of nodes(input)) {
          for (const attr of node.openingElement.attributes) {
            if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name, { name: marker })) continue;
            let start = attr.start!;
            // We inserted exactly one preceding space. Recast retains it when
            // moving an unchanged opening tag; generated tags do too.
            if (input[start - 1] !== " ") throw new Error("Marker whitespace was unexpectedly changed");
            start--;
            edits.push({ start: start - prefix.length, end: attr.end! - prefix.length, text: "" });
          }
        }
        const out = splice(text, edits);
        if (out.includes(marker)) throw new Error("Batch marker escaped cleanup");
        return out;
      };
      const removed: Extract<SourceBatchResult, { ok: true }>["removed"] = {};
      for (const op of batch.operations) {
        const l = "target" in op ? check(op.target, op.method === "patchArrowTerminal" ? "arrow" : op.method === "ensureRefOnShape" ? "ref" : op.method === "unwrapJsxGroup" ? "group" : "layout") : undefined;
        const p = "parent" in op ? check(op.parent, "container") : undefined;
        if ("as" in op) {
          if (identities.has(op.as)) throw new Error(`Duplicate element handle ${op.as}`);
          identities.set(op.as, `new-${identities.size}`);
        }
        switch (op.method) {
          case "patchJsxProps": patch(op.target, op.props); break;
          case "ensureRefOnShape": apply(ensureRefOnElement(content, l!.line, l!.column, l!.stableId)); break;
          case "patchArrowTerminal": {
            if (op.prop !== "start" && op.prop !== "end") throw new Error("Expected an arrow terminal");
            let value = op.value;
            if (typeof value !== "string") {
              const target = check(value.ref, "ref");
              const ref = ensureRefOnElement(content, target.line, target.column, target.stableId);
              apply(ref);
              if (!ref.ok) break;
              value = `@ref:${ref.refName}`;
            }
            const arrow = check(op.target, "arrow");
            apply(patchArrowTerminal(content, arrow.line, arrow.column, op.prop, value, arrow.stableId));
            break;
          }
          case "deleteJsxElement": {
            const r = deleteJsxElement(content, l!.line, l!.column, l!.stableId);
            if (r.ok && r.removed) removed[op.target] = { ...r.removed, text: clean(r.removed.text, true) };
            apply(r); break;
          }
          case "unwrapJsxGroup": apply(unwrapJsxGroup(content, l!.line, l!.column, l!.stableId)); break;
          case "moveJsxToParent":
            apply(moveJsxToParent(content, l!.line, l!.column, p!.line, p!.column, l!.stableId, p!.stableId));
            patch(op.target, op.props); break;
          case "reorderJsxChildren":
            apply(reorderJsxChildrenByKeys(content, p!.line, p!.column, op.children.map((h) => check(h, "layout").stableId), p!.stableId)); break;
          case "insertJsxChild":
            if (!LAYOUT_TAGS.has(op.tag)) throw new Error("Expected a layout tag to insert");
            apply(insertJsxChild(content, p!.line, p!.column, op.tag, { ...omitEventHandlerProps(op.props), [marker]: identities.get(op.as)! }, p!.stableId)); break;
          case "restoreJsxElement": {
            // Mark the exact restored root before insertion; never guess it by
            // its content, position or a patcher's best-effort return locator.
            const parsed = parseAst(`const restored = (${op.text});`);
            if (parsed.error) throw new Error(parsed.error);
            const root = parsed.ast.program.body[0]?.declarations?.[0]?.init;
            if (!t.isJSXElement(root)) throw new Error("Restore text must be a JSX element");
            const restored = nodes(`const restored = (${op.text});`);
            const edits: Edits = [];
            for (const [i, { node }] of restored.entries()) {
              const handle = i === 0 ? op.as : `${op.as}/${i}`;
              if (i > 0) {
                if (identities.has(handle)) throw new Error(`Duplicate element handle ${handle}`);
                identities.set(handle, `new-${identities.size}`);
              }
              const at = node.openingElement.name.end! - "const restored = (".length;
              edits.push({ start: at, end: at, text: ` ${marker}="${identities.get(handle)}"` });
            }
            const text = splice(op.text, edits);
            apply(restoreJsxElement(content, p!.line, p!.column, p!.stableId, op.index, text)); break;
          }
          case "wrapJsxChildrenInGroup":
            apply(wrapJsxChildrenInGroup(content, p!.line, p!.column, op.children.map((h) => check(h, "layout").stableId), { ...op.props, [marker]: identities.get(op.as)! }, p!.stableId)); break;
          default: throw new Error("Unknown source operation");
        }
      }
      const locators: Record<string, SourceLocator | null> = {};
      // Strip first: marker widths must not contaminate the returned columns.
      const finalMarked = nodes(content);
      const identitiesById = new Map(finalMarked.map(({ node, id }) => [id, readStringAttr(node.openingElement, marker)]));
      content = clean(content);
      const final = nodes(content);
      for (const [handle, identity] of identities) {
        if (identity === SCENE_ROOT_STABLE_ID) { locators[handle] = { stableId: identity, line: 0, column: 0, tag: "__root__" }; continue; }
        const found = final.find(({ id }) => identitiesById.get(id) === identity);
        locators[handle] = found ? locator(found.node, found.id) : null;
      }
      result = { ok: true, revision: rememberSource(content), written: content !== original, locators, removed };
      return { ok: true, content };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), locked: (e as { locked?: boolean }).locked };
    }
  }, log);
  if (!committed.ok) return result && !result.ok ? result : { ok: false, error: committed.error, locked: committed.locked };
  if (committed.written) {
    try { onWrite?.(fullPath); }
    catch (e) { log(`[solidraw] source committed, but change notification failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return result!;
}
