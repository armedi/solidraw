import { readFileSync } from "node:fs";
import path from "node:path";
import { omitEventHandlerProps } from "../shared/event-props.ts";
import { checkMermaidConvertible, convertMermaidToShapes, changeMermaidConversion, mermaidConversionStatus } from "./convert-mermaid.ts";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { ensureRefOnElement, patchArrowTerminal as patchArrowTerminalAst } from "./ref-jsx.ts";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  reorderJsxChildrenByKeys,
  restoreJsxElement,
  unwrapJsxGroup,
  wrapJsxChildrenInGroup,
} from "./jsx-structure.ts";
import { commitSource, type BuildResult } from "./file-store.ts";
import { resolveSceneRoot } from "./scene-root.ts";
import { ASSET_DIRECTORY, saveAssetFile } from "./save-asset.ts";
import { commitSourceBatchOnce, expectSourceTag } from "./source-batch.ts";
import { sourceRevision } from "./source-revision.ts";
import {
  createPageFile,
  deletePageFile,
  isPagesOrderLocked,
  readPagesManifest,
  renamePageModule,
  reorderPagesBySlug,
  type PageIdPolicy,
} from "./pages.ts";

type Req = Record<string, any>;
export type ApiContext = {
  root: string;
  log: (msg: string) => void;
  onWrite?: (file: string) => void;
  pagesDir?: string;
  /** How page discovery resolves missing `@solidraw-page-id` comments. */
  pageIdPolicy?: PageIdPolicy;
};

/** Resolve a root-relative file from the client, refusing anything outside the root. */
export function resolveInRoot(root: string, file: string): string {
  const full = path.resolve(root, String(file ?? "").replace(/^\/+/, ""));
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Path outside project: ${file}`);
  if (!/\.(tsx|jsx)$/.test(full)) throw new Error(`Not a JSX source file: ${file}`);
  return full;
}

type MutateBuild = BuildResult & { line?: number; column?: number; stableId?: string; refName?: string; removed?: import("./jsx-structure.ts").RemovedJsxElement };

async function mutate(ctx: ApiContext, r: Req, method: string, build: (current: string) => MutateBuild) {
  const full = resolveInRoot(ctx.root, r.file);
  let meta: Omit<MutateBuild, "ok" | "content" | "error"> = {};
  let conflict: { conflict: true; revision: string } | undefined;
  const res = await commitSource(full, (cur) => {
    if (r.revision != null && r.revision !== sourceRevision(cur)) {
      conflict = { conflict: true, revision: sourceRevision(cur) };
      return { ok: false, error: "Source revision changed" };
    }
    try {
      if (["patchJsxProps", "deleteJsxElement", "moveJsxToParent", "ensureRefOnShape", "patchArrowTerminal", "unwrapJsxGroup"].includes(method)) {
        expectSourceTag(cur, r, r.expectedTag, method === "patchArrowTerminal" ? "arrow" : method === "ensureRefOnShape" ? "ref" : method === "unwrapJsxGroup" ? "group" : "layout");
      }
      if (["moveJsxToParent", "insertJsxChild", "restoreJsxElement", "wrapJsxChildrenInGroup", "reorderJsxChildren"].includes(method)) {
        expectSourceTag(cur, { stableId: r.parentStableId, line: r.parentLine, column: r.parentColumn }, r.expectedParentTag, "container");
      }
      const built = build(cur);
      if (built.ok) {
        meta = { line: built.line, column: built.column, stableId: built.stableId };
        if (built.refName) meta.refName = built.refName;
        if (built.removed) meta.removed = built.removed;
      }
      return built;
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  }, ctx.log);
  if (!res.ok) return { ok: false as const, error: res.error, locked: res.locked, ...conflict };
  if (res.written) ctx.onWrite?.(full);
  return { ok: true as const, written: res.written, newContent: res.content, revision: sourceRevision(res.content), ...meta };
}

export const api = {
  applySourceBatch(ctx: ApiContext, r: Req) {
    return commitSourceBatchOnce(resolveInRoot(ctx.root, r.file), r as never, ctx.log, ctx.onWrite);
  },
  checkMermaidConvertible(ctx: ApiContext, r: Req) {
    return checkMermaidConvertible(ctx, r as never);
  },
  convertMermaidToShapes(ctx: ApiContext, r: Req) {
    return convertMermaidToShapes(ctx, r as never);
  },
  undoMermaidConversion(ctx: ApiContext, r: Req) {
    return changeMermaidConversion(ctx, r.txId, "original");
  },
  redoMermaidConversion(ctx: ApiContext, r: Req) {
    return changeMermaidConversion(ctx, r.txId, "converted");
  },
  mermaidConversionStatus(ctx: ApiContext, r: Req) {
    return mermaidConversionStatus(ctx, r.txId);
  },
  patchJsxProps(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "patchJsxProps", (cur) => {
      let content = cur;
      for (const [prop, value] of Object.entries(omitEventHandlerProps(r.props ?? {}))) {
        if (value === undefined || value === null) continue;
        const res = patchJsxAttribute(content, r.line, r.column, prop, value as never, r.stableId);
        if (!res.ok) return res;
        content = res.content;
      }
      return { ok: true, content };
    });
  },
  reorderJsxChildren(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "reorderJsxChildren", (cur) =>
      reorderJsxChildrenByKeys(cur, r.parentLine, r.parentColumn, r.orderedKeys, r.parentStableId) as never);
  },
  insertJsxChild(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "insertJsxChild", (cur) =>
      insertJsxChild(cur, r.parentLine, r.parentColumn, r.tag, omitEventHandlerProps(r.props ?? {}), r.parentStableId) as never);
  },
  deleteJsxElement(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "deleteJsxElement", (cur) => deleteJsxElement(cur, r.line, r.column, r.stableId) as never);
  },
  restoreJsxElement(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "restoreJsxElement", (cur) => restoreJsxElement(cur, r.parentLine, r.parentColumn, r.parentStableId, r.index, r.text));
  },
  moveJsxToParent(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "moveJsxToParent", (cur) =>
      moveJsxToParent(cur, r.line, r.column, r.parentLine, r.parentColumn, r.stableId, r.parentStableId) as never);
  },
  resolveSceneRoot(ctx: ApiContext, r: Req) {
    try {
      const full = resolveInRoot(ctx.root, r.file);
      const source = readFileSync(full, "utf8");
      return { ...resolveSceneRoot(source), revision: sourceRevision(source) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  wrapJsxChildrenInGroup(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "wrapJsxChildrenInGroup", (cur) =>
      wrapJsxChildrenInGroup(
        cur,
        r.parentLine,
        r.parentColumn,
        r.orderedChildStableIds ?? [],
        r.groupProps ?? {},
        r.parentStableId,
      ) as never);
  },
  unwrapJsxGroup(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "unwrapJsxGroup", (cur) => unwrapJsxGroup(cur, r.line, r.column, r.stableId) as never);
  },
  ensureRefOnShape(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "ensureRefOnShape", (cur) => ensureRefOnElement(cur, r.line, r.column, r.stableId) as never);
  },
  patchArrowTerminal(ctx: ApiContext, r: Req) {
    return mutate(ctx, r, "patchArrowTerminal", (cur) => patchArrowTerminalAst(cur, r.line, r.column, r.prop, r.value, r.stableId) as never);
  },
  async saveAsset(ctx: ApiContext, r: Req) {
    try {
      const out = await saveAssetFile(ctx.root, String(r.fileName ?? "paste.png"), String(r.data ?? ""));
      ctx.onWrite?.(path.join(ctx.root, "public", ASSET_DIRECTORY));
      return { ok: true as const, ...out };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  },
  listPages(ctx: ApiContext) {
    const pagesDir = ctx.pagesDir ?? "pages";
    return {
      ok: true as const,
      pages: readPagesManifest(ctx.root, pagesDir, ctx.log, ctx.pageIdPolicy),
      orderLocked: isPagesOrderLocked(ctx.root, pagesDir, ctx.log),
    };
  },
  reorderPages(ctx: ApiContext, r: Req) {
    const pagesDir = ctx.pagesDir ?? "pages";
    const slugs = Array.isArray(r.slugs) ? r.slugs.map(String) : [];
    const out = reorderPagesBySlug(ctx.root, pagesDir, slugs, ctx.log);
    if (!out.ok) return out;
    ctx.onWrite?.(path.resolve(ctx.root, out.metaPath));
    return { ok: true as const };
  },
  createPage(ctx: ApiContext, r: Req) {
    const pagesDir = ctx.pagesDir ?? "pages";
    const insertIndex = typeof r.insertIndex === "number" ? r.insertIndex : undefined;
    const out = createPageFile(ctx.root, pagesDir, String(r.name ?? "page"), ctx.log, insertIndex);
    if (!out.ok) return out;
    ctx.onWrite?.(path.resolve(ctx.root, out.spec.modulePath));
    return { ok: true as const, page: out.spec };
  },
  renamePage(ctx: ApiContext, r: Req) {
    const pagesDir = ctx.pagesDir ?? "pages";
    const modulePath = String(r.modulePath ?? "");
    const out = renamePageModule(ctx.root, pagesDir, modulePath, String(r.name ?? ""), ctx.log);
    if (!out.ok) return out;
    ctx.onWrite?.(path.resolve(ctx.root, out.spec.modulePath));
    return {
      ok: true as const,
      page: out.spec,
      previousModulePath: out.previousModulePath ?? modulePath,
      renamedFile: out.renamedFile,
    };
  },
  deletePage(ctx: ApiContext, r: Req) {
    const pagesDir = ctx.pagesDir ?? "pages";
    const mod = String(r.modulePath ?? "");
    const out = deletePageFile(ctx.root, pagesDir, mod, ctx.log);
    if (!out.ok) return out;
    ctx.onWrite?.(path.resolve(ctx.root, mod));
    return { ok: true as const };
  },
};

export type ApiMethod = keyof typeof api;
