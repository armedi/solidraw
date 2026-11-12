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
import { saveAssetFile } from "./save-asset.ts";
import {
  createPageFile,
  deletePageFile,
  isPagesOrderLocked,
  readPagesManifest,
  renamePageModule,
  reorderPagesBySlug,
} from "./pages.ts";

type Req = Record<string, any>;
export type ApiContext = {
  root: string;
  log: (msg: string) => void;
  onWrite?: (file: string) => void;
  pagesDir?: string;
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

async function mutate(ctx: ApiContext, file: string, build: (current: string) => MutateBuild) {
  const full = resolveInRoot(ctx.root, file);
  let meta: Omit<MutateBuild, "ok" | "content" | "error"> = {};
  const res = await commitSource(full, (cur) => {
    const r = build(cur);
    if (r.ok) {
      meta = { line: r.line, column: r.column, stableId: r.stableId };
      if (r.refName) meta.refName = r.refName;
      if (r.removed) meta.removed = r.removed;
    }
    return r;
  }, ctx.log);
  if (!res.ok) return { ok: false as const, error: res.error, locked: res.locked };
  if (res.written) ctx.onWrite?.(full);
  return { ok: true as const, written: res.written, newContent: res.content, ...meta };
}

export const api = {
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
    return mutate(ctx, r.file, (cur) => {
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
    return mutate(ctx, r.file, (cur) =>
      reorderJsxChildrenByKeys(cur, r.parentLine, r.parentColumn, r.orderedKeys, r.parentStableId) as never);
  },
  insertJsxChild(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
      insertJsxChild(cur, r.parentLine, r.parentColumn, r.tag, omitEventHandlerProps(r.props ?? {}), r.parentStableId) as never);
  },
  deleteJsxElement(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => deleteJsxElement(cur, r.line, r.column, r.stableId) as never);
  },
  restoreJsxElement(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => restoreJsxElement(cur, r.parentLine, r.parentColumn, r.parentStableId, r.index, r.text));
  },
  moveJsxToParent(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
      moveJsxToParent(cur, r.line, r.column, r.parentLine, r.parentColumn, r.stableId, r.parentStableId) as never);
  },
  resolveSceneRoot(ctx: ApiContext, r: Req) {
    try {
      const full = resolveInRoot(ctx.root, r.file);
      const source = readFileSync(full, "utf8");
      return resolveSceneRoot(source);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  wrapJsxChildrenInGroup(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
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
    return mutate(ctx, r.file, (cur) => unwrapJsxGroup(cur, r.line, r.column, r.stableId) as never);
  },
  ensureRefOnShape(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => ensureRefOnElement(cur, r.line, r.column, r.stableId) as never);
  },
  patchArrowTerminal(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => patchArrowTerminalAst(cur, r.line, r.column, r.prop, r.value, r.stableId) as never);
  },
  async saveAsset(ctx: ApiContext, r: Req) {
    try {
      const out = await saveAssetFile(ctx.root, String(r.fileName ?? "paste.png"), String(r.data ?? ""));
      ctx.onWrite?.(path.join(ctx.root, "public", "solidraw-assets"));
      return { ok: true as const, ...out };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  },
  listPages(ctx: ApiContext) {
    const pagesDir = ctx.pagesDir ?? "pages";
    return {
      ok: true as const,
      pages: readPagesManifest(ctx.root, pagesDir, ctx.log),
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
