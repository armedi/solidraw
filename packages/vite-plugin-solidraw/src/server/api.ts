import path from "node:path";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { inspectJsxElement } from "./inspect-jsx.ts";
import { inspectJsxElementLayout } from "./inspect-jsx-layout.ts";
import {
  deleteJsxElement,
  insertJsxChild,
  moveJsxToParent,
  reorderJsxChildrenByKeys,
  reorderJsxSibling,
} from "./jsx-structure.ts";
import { commitSource, readSerialized, type BuildResult } from "./file-store.ts";

type Req = Record<string, any>;
export type ApiContext = { root: string; log: (msg: string) => void; onWrite?: (file: string) => void };

/** Resolve a root-relative file from the client, refusing anything outside the root. */
export function resolveInRoot(root: string, file: string): string {
  const full = path.resolve(root, String(file ?? "").replace(/^\/+/, ""));
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Path outside project: ${file}`);
  if (!/\.(tsx|jsx)$/.test(full)) throw new Error(`Not a JSX source file: ${file}`);
  return full;
}

async function mutate(ctx: ApiContext, file: string, build: (current: string) => BuildResult & { line?: number; column?: number }) {
  const full = resolveInRoot(ctx.root, file);
  let meta: { line?: number; column?: number } = {};
  const res = await commitSource(full, (cur) => {
    const r = build(cur);
    if (r.ok) meta = { line: r.line, column: r.column };
    return r;
  }, ctx.log);
  if (!res.ok) return { ok: false as const, error: res.error, locked: res.locked };
  if (res.written) ctx.onWrite?.(full);
  return { ok: true as const, written: res.written, newContent: res.content, ...meta };
}

export const api = {
  async inspectJsxElement(ctx: ApiContext, r: Req) {
    const text = await readSerialized(resolveInRoot(ctx.root, r.file));
    return inspectJsxElement(text, r.line, r.column, r.stableId);
  },
  async inspectJsxElementLayout(ctx: ApiContext, r: Req) {
    const text = await readSerialized(resolveInRoot(ctx.root, r.file));
    return inspectJsxElementLayout(text, r.line, r.column, r.stableId);
  },
  patchJsxProps(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => {
      let content = cur;
      for (const [prop, value] of Object.entries(r.props ?? {})) {
        if (value === undefined || value === null) continue;
        const res = patchJsxAttribute(content, r.line, r.column, prop, value as never, r.stableId);
        if (!res.ok) return res;
        content = res.content;
      }
      return { ok: true, content };
    });
  },
  reorderJsxSibling(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => reorderJsxSibling(cur, r.line, r.column, r.direction, r.stableId) as never);
  },
  reorderJsxChildren(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
      reorderJsxChildrenByKeys(cur, r.parentLine, r.parentColumn, r.orderedKeys, r.parentStableId) as never);
  },
  insertJsxChild(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
      insertJsxChild(cur, r.parentLine, r.parentColumn, r.tag, r.props ?? {}, r.parentStableId) as never);
  },
  deleteJsxElement(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) => deleteJsxElement(cur, r.line, r.column, r.stableId) as never);
  },
  moveJsxToParent(ctx: ApiContext, r: Req) {
    return mutate(ctx, r.file, (cur) =>
      moveJsxToParent(cur, r.line, r.column, r.parentLine, r.parentColumn, r.stableId, r.parentStableId) as never);
  },
};

export type ApiMethod = keyof typeof api;
