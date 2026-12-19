import { randomUUID } from "node:crypto";
import * as t from "@babel/types";
import type { SourceBatch, SourceBatchResult, SourceLocator, SourceProps } from "../shared/source-batch.ts";
import { CONTAINER_TAGS, LAYOUT_TAGS } from "../shared/shapes.ts";
import { omitEventHandlerProps } from "../shared/event-props.ts";
import { computeStructuralIds, jsxTagName } from "./ids.ts";
import { findJsxElementPath, parseAst, readStringAttr } from "./jsx-locator.ts";
import { commitSource, enqueue } from "./file-store.ts";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { ensureRefOnElement, patchArrowTerminal } from "./ref-jsx.ts";
import { deleteJsxElement, insertJsxChild, moveJsxToParent, reorderJsxChildrenByKeys, restoreJsxElement, unwrapJsxGroup, wrapJsxChildrenInGroup } from "./jsx-structure.ts";
import { cellAtPath, hasDynamicChildren, patchTableCell, tableRows } from "./table-source.ts";
import { sceneRootJsxNode, SCENE_ROOT_STABLE_ID } from "./scene-root.ts";
import { recordedHistory, sourceRevision, type RecordedWrite } from "./source-revision.ts";

const containers = CONTAINER_TAGS;
type TagRole = "layout" | "container" | "arrow" | "ref" | "group";
type Locator = { stableId?: string; line?: number; column?: number };
export function expectSourceTag(source: string, locator: Locator, expected?: string, role: TagRole = "layout") {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(parsed.error);
  expectTagIn(parsed.ast, locator, expected, role);
}
/** expectSourceTag on an already parsed (and only read) AST of the source. */
function expectTagIn(ast: Parameters<typeof findJsxElementPath>[0], locator: Locator, expected?: string, role: TagRole = "layout") {
  if (locator.stableId === SCENE_ROOT_STABLE_ID) {
    if (role !== "container" || !sceneRootJsxNode(ast)) throw new Error("Expected a layout element, not the scene root");
    return;
  }
  const node = (findJsxElementPath(ast, locator) as { node: t.JSXElement } | null)?.node;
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

/**
 * Reject inserted table markup that is not a literal `tr`/`th`/`td` grid. The
 * CLI generates it, but the HTTP endpoint is callable by anything, and this
 * markup is spliced into the user's file verbatim.
 */
function expectTableChildren(source: string) {
  const parsed = parseAst(`const table = <table>${source}</table>;`);
  if (parsed.error) throw Object.assign(new Error(`Inserted table markup does not parse: ${parsed.error}`), { locked: true });
  const statement = (parsed.ast as t.File).program.body[0];
  const table = (t.isVariableDeclaration(statement) ? statement.declarations[0]?.init : undefined) as t.JSXElement | undefined;
  if (!t.isJSXElement(table)) throw Object.assign(new Error("Inserted table markup does not parse"), { locked: true });
  const rows = tableRows(table) as Array<{ row: unknown; cells: unknown[] }>;
  for (const row of rows) {
    const rowElement = row.row as t.JSXElement;
    if (!t.isJSXElement(rowElement) || !t.isJSXIdentifier(rowElement.openingElement.name) || rowElement.openingElement.name.name !== "tr") {
      throw Object.assign(new Error("Inserted table markup may only contain literal rows"), { locked: true });
    }
    for (const cell of row.cells) {
      const element = cell as t.JSXElement;
      if (!t.isJSXElement(element)) throw Object.assign(new Error("Inserted table markup may only contain literal cells"), { locked: true });
      const name = element.openingElement.name;
      if (!t.isJSXIdentifier(name) || (name.name !== "th" && name.name !== "td")) throw Object.assign(new Error("Inserted table markup may only contain literal cells"), { locked: true });
      if (hasDynamicChildren(element.children ?? [])) throw Object.assign(new Error("Inserted table markup must be literal"), { locked: true });
    }
  }
}

/** Handles an operation names; every other element in a batch is context. */
function referencedHandles(batch: SourceBatch): Set<string> {
  const out = new Set<string>();
  for (const op of batch.operations) {
    if ("target" in op) out.add(op.target);
    if ("parent" in op) out.add(op.parent);
    if ("children" in op && Array.isArray(op.children)) for (const c of op.children) out.add(c);
    if (op.method === "patchArrowTerminal" && typeof op.value !== "string") out.add(op.value.ref);
  }
  return out;
}

/** The byte offsets of an element that a replacement can leave untouched. */
type Extent = { start: number; openEnd: number; closeStart?: number; end: number };

/**
 * Where an element is after one recorded replacement, or undefined if the
 * replacement touched it. Untouched means: wholly before the span (same
 * offsets), wholly after it (shifted by the length change), or enclosing it
 * with both of its tags outside the span (its closing tag shifts).
 */
function mapElement(e: Extent, w: RecordedWrite): Extent | undefined {
  const spanEnd = w.start + w.oldLength, delta = w.newLength - w.oldLength;
  if (e.end <= w.start) return e;
  if (e.start >= spanEnd) return { start: e.start + delta, openEnd: e.openEnd + delta, closeStart: e.closeStart == null ? undefined : e.closeStart + delta, end: e.end + delta };
  if (e.closeStart != null && e.openEnd <= w.start && e.closeStart >= spanEnd) return { ...e, closeStart: e.closeStart + delta, end: e.end + delta };
  return undefined;
}
const extentOf = (node: t.JSXElement): Extent => ({ start: node.start!, openEnd: node.openingElement.end!, closeStart: node.closingElement?.start ?? undefined, end: node.end! });

/**
 * Rebase a batch's locators from the revision they were read from onto the
 * current source, through the file's linear history of recorded writes (the
 * conversion, its undo and redo, each with its exact replaced span). Any other
 * write since that revision, the server's or not, or a revision that occurs
 * twice in the history, is a conflict. Context elements that do not map are
 * dropped; a referenced one makes this a conflict.
 */
function rebaseLocators(fullPath: string, batch: SourceBatch, current: string, stamp: string | undefined): SourceBatch["elements"] | undefined {
  const history = recordedHistory(fullPath, batch.revision, current, stamp);
  if (!history) return undefined;
  const { source: before, writes: chain } = history;
  const old = new Map<string, t.JSXElement[]>();
  for (const { node, id } of nodes(before)) old.set(id, [...(old.get(id) ?? []), node]);
  const byStart = new Map(nodes(current).map((entry) => [entry.node.start!, entry]));
  const referenced = referencedHandles(batch);
  const out: SourceBatch["elements"] = {};
  for (const [handle, loc] of Object.entries(batch.elements)) {
    if (loc.stableId === SCENE_ROOT_STABLE_ID) { out[handle] = loc; continue; }
    const candidates = old.get(loc.stableId) ?? [];
    let at: Extent | undefined = candidates.length === 1 && jsxTagName(candidates[0] as never) === loc.tag ? extentOf(candidates[0]) : undefined;
    for (const w of chain) if (at) at = mapElement(at, w);
    const found = at && byStart.get(at.start);
    const same = found && at && jsxTagName(found.node as never) === loc.tag && sameExtent(extentOf(found.node), at);
    if (same) out[handle] = locator(found.node, found.id);
    else if (referenced.has(handle)) return undefined;
  }
  return out;
}
const sameExtent = (a: Extent, b: Extent) => a.start === b.start && a.openEnd === b.openEnd && a.closeStart === b.closeStart && a.end === b.end;

/**
 * Results of committed batches by client batch id, so a replayed request (a
 * retry after a lost response) returns the first result instead of applying
 * its operations again. Failures are not stored. The store is in memory and
 * bounded to the last 256 committed batches: a replay of an older batch, or
 * any replay after the dev server restarts, is not recognized and is checked
 * like a new batch (its revision no longer matches the file it changed, so it
 * conflicts unless the file has come back to that exact content).
 */
const MAX_REPLAYS = 256;
const committedBatches = new Map<string, SourceBatchResult>();

/** One batch id at a time, per file; a replay waits for the first attempt. */
export function commitSourceBatchOnce(fullPath: string, batch: SourceBatch, log: (message: string) => void, onWrite?: (file: string) => void): Promise<SourceBatchResult> {
  if (typeof batch.batchId !== "string" || !batch.batchId || batch.batchId.length > 128) {
    return Promise.resolve({ ok: false, error: "Supply a client-generated batchId of at most 128 characters" });
  }
  const key = `${fullPath}\0${batch.batchId}`;
  return enqueue(`\0source-batch\0${key}`, async () => {
    const stored = committedBatches.get(key);
    if (stored) return stored;
    const result = await commitSourceBatch(fullPath, batch, log, onWrite);
    if (result.ok) {
      committedBatches.set(key, result);
      while (committedBatches.size > MAX_REPLAYS) committedBatches.delete(committedBatches.keys().next().value!);
    }
    return result;
  });
}

/** All identity is planted in memory after the revision check, before any edit.
 * Existing text-splice patchers can reparse freely: the markers travel with the
 * actual elements through moves/reorders/wraps, including identical siblings.
 * No marker-bearing string is ever handed to the file store or a caller.
 */
async function commitSourceBatch(fullPath: string, batch: SourceBatch, log: (message: string) => void, onWrite?: (file: string) => void): Promise<SourceBatchResult> {
  let result: SourceBatchResult | undefined;
  const committed = await commitSource(fullPath, (original, stamp) => {
    const revision = sourceRevision(original);
    try {
      if (batch.revision !== revision) {
        const elements = rebaseLocators(fullPath, batch, original, stamp);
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
      // Lookups only read the parse of the current content, so one parse per
      // content is enough: it is redone exactly when an operation changes it.
      // (Re-parsing the whole file per element made one ungroup of a converted
      // node take ~20 s.) Patchers get the string and parse for themselves.
      let parsedFor: string | undefined;
      let parsedContent: { ast: Parameters<typeof findJsxElementPath>[0]; nodes: ReturnType<typeof nodes> } | undefined;
      const current = () => {
        if (parsedFor !== content || !parsedContent) {
          const parsed = parseAst(content);
          if (parsed.error) throw new Error(parsed.error);
          parsedContent = { ast: parsed.ast, nodes: computeStructuralIds(parsed.ast).map(({ node, id }) => ({ node: node as unknown as t.JSXElement, id })) };
          parsedFor = content;
        }
        return parsedContent;
      };
      const locate = (handle: string): SourceLocator => {
        const identity = identities.get(handle);
        if (identity === SCENE_ROOT_STABLE_ID) return { stableId: SCENE_ROOT_STABLE_ID, line: 0, column: 0, tag: "__root__" };
        if (identity == null) throw new Error(`Unknown element handle ${handle}`);
        const found = current().nodes.find(({ node }) => readStringAttr(node.openingElement, marker) === identity);
        if (!found) throw new Error(`Element ${handle} was removed earlier in this batch`);
        return locator(found.node, found.id);
      };
      const check = (handle: string, role: TagRole) => {
        const loc = locate(handle);
        expectTagIn(current().ast, loc, batch.elements[handle]?.tag, role);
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
          if (prop.startsWith("cell:")) {
            // A table cell is addressed by its static path in the current
            // revision; the table element itself is the batch target.
            const tablePath = findJsxElementPath(current().ast, { stableId: l.stableId, line: l.line, column: l.column }) as { node: t.JSXElement } | null;
            const table = tablePath?.node;
            if (!table) throw Object.assign(new Error(`No table with id ${l.stableId}`), { locked: true });
            const cell = cellAtPath(table, prop.slice(5));
            const result = cell
              ? patchTableCell(content, cell, String(value))
              : { ok: false as const, error: `Cell ${prop.slice(5)} is not a literal cell in this table`, locked: true };
            apply(result as never);
            continue;
          }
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
              value = value.binding
                ? `@bind:${JSON.stringify({ to: ref.refName, ...value.binding })}`
                : `@ref:${ref.refName}`;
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
          case "insertJsxChild": {
            if (!LAYOUT_TAGS.has(op.tag)) throw new Error("Expected a layout tag to insert");
            // `children` markup is accepted only for a table, and only when it
            // is a literal grid: the client never gets to write arbitrary JSX.
            if (op.children != null) {
              if (op.tag !== "table") throw new Error("Only a table may be inserted with children");
              expectTableChildren(op.children);
            }
            apply(insertJsxChild(content, p!.line, p!.column, op.tag, { ...omitEventHandlerProps(op.props), [marker]: identities.get(op.as)! }, p!.stableId, op.children));
            break;
          }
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
      const finalMarked = current().nodes;
      const identitiesById = new Map(finalMarked.map(({ node, id }) => [id, readStringAttr(node.openingElement, marker)]));
      content = clean(content);
      const final = nodes(content);
      for (const [handle, identity] of identities) {
        if (identity === SCENE_ROOT_STABLE_ID) { locators[handle] = { stableId: identity, line: 0, column: 0, tag: "__root__" }; continue; }
        const found = final.find(({ id }) => identitiesById.get(id) === identity);
        locators[handle] = found ? locator(found.node, found.id) : null;
      }
      result = { ok: true, revision: sourceRevision(content), written: content !== original, locators, removed };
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
