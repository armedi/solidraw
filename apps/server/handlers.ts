import { join, relative, resolve } from "@std/path";
import type { PatchJsxPropRequest, ProjectUiState } from "../../bindings.d.ts";
import { listProjectFiles, resolveProjectPath } from "./project-files.ts";
import {
  startPreviewDevServer,
  stopPreviewDevServer,
  type DevServerHandle,
} from "./preview-dev.ts";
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
import { loadUiState, saveUiState } from "./ui-state.ts";
import { ensureStableJsxIds, readJsxForEdit } from "./jsx-locator.ts";
import { writeTextFileIfChanged } from "./project-file-write.ts";

export type StructureWriteResult =
  | { ok: true; newContent: string; line?: number; column?: number }
  | { ok: false; error: string; locked?: boolean };

async function writeStructureEdit(
  ctx: AppContext,
  relPath: string,
  result: { ok: boolean; content?: string; error?: string; locked?: boolean; line?: number; column?: number },
): Promise<StructureWriteResult> {
  if (!result.ok) {
    return { ok: false, error: result.error ?? "Structure edit failed", locked: result.locked };
  }
  const full = resolveProjectPath(ctx.projectRoot, relPath);
  await writeTextFileIfChanged(full, result.content!);
  return { ok: true, newContent: result.content!, line: result.line, column: result.column };
}

export type WriteProjectFileResult = {
  written: boolean;
  /** Disk text after save (when it differs from the client buffer). */
  normalizedContent?: string;
};

export type DevSyncMetrics = {
  projectFileWrites: number;
};

export type AppContext = {
  repoRoot: string;
  projectRoot: string;
  previewDev: DevServerHandle | null;
  devSyncMetrics: DevSyncMetrics;
};

export function createContext(repoRoot: string, initialProject: string): AppContext {
  return {
    repoRoot,
    projectRoot: resolve(initialProject),
    previewDev: null,
    devSyncMetrics: { projectFileWrites: 0 },
  };
}

export async function restartPreviewDev(ctx: AppContext) {
  await stopPreviewDevServer(ctx.previewDev);
  ctx.previewDev = await startPreviewDevServer(ctx.projectRoot, ctx.repoRoot);
}

async function ensurePreviewDev(ctx: AppContext) {
  if (!ctx.previewDev) await restartPreviewDev(ctx);
  return ctx.previewDev!;
}

function normalizeProjectFile(ctx: AppContext, file: string): string {
  if (file.startsWith(ctx.projectRoot)) {
    return relative(ctx.projectRoot, file);
  }
  return file.replace(/^\.\//, "").replace(/^\//, "");
}

export const handlers = {
  async getProjectRoot(ctx: AppContext) {
    return ctx.projectRoot;
  },

  async openFolder(ctx: AppContext, path: string) {
    if (!path) throw new Error("Folder path is required");
    ctx.projectRoot = resolve(path);
    ctx.devSyncMetrics.projectFileWrites = 0;
    await restartPreviewDev(ctx);
    return ctx.projectRoot;
  },

  async listProjectFiles(ctx: AppContext) {
    return listProjectFiles(ctx.projectRoot);
  },

  async readProjectFile(ctx: AppContext, relPath: string) {
    const full = resolveProjectPath(ctx.projectRoot, relPath);
    if (/\.(tsx|jsx)$/i.test(relPath)) {
      return await readJsxForEdit(full);
    }
    return await Deno.readTextFile(full);
  },

  async writeProjectFile(ctx: AppContext, relPath: string, content: string): Promise<WriteProjectFileResult> {
    const full = resolveProjectPath(ctx.projectRoot, relPath);
    let toWrite = content;
    if (/\.(tsx|jsx)$/i.test(relPath)) {
      toWrite = ensureStableJsxIds(content).content;
    }
    const written = await writeTextFileIfChanged(full, toWrite);
    if (written) ctx.devSyncMetrics.projectFileWrites++;
    return {
      written,
      normalizedContent: toWrite !== content ? toWrite : undefined,
    };
  },

  async getDevSyncMetrics(ctx: AppContext): Promise<DevSyncMetrics> {
    return { ...ctx.devSyncMetrics };
  },

  async resetDevSyncMetrics(ctx: AppContext) {
    ctx.devSyncMetrics.projectFileWrites = 0;
  },

  async getPreviewUrl(ctx: AppContext) {
    const dev = await ensurePreviewDev(ctx);
    return `${dev.url}/preview.html`;
  },

  async getDevServerLog(ctx: AppContext) {
    const dev = await ensurePreviewDev(ctx);
    return dev.logs;
  },

  async getUiState(ctx: AppContext) {
    return loadUiState(ctx.projectRoot);
  },

  async saveUiState(ctx: AppContext, state: ProjectUiState) {
    await saveUiState(ctx.projectRoot, state);
  },

  async inspectJsxElement(
    ctx: AppContext,
    req: { file: string; line: number; column: number; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    return inspectJsxElement(content, req.line, req.column, req.stableId);
  },

  async patchJsxProp(ctx: AppContext, req: PatchJsxPropRequest) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const original = await readJsxForEdit(full);
    const result = patchJsxAttribute(
      original,
      req.line,
      req.column,
      req.prop,
      req.value,
      req.stableId,
    );
    if (!result.ok) {
      return { ok: false as const, error: result.error, locked: result.locked };
    }
    await writeTextFileIfChanged(full, result.content);
    return { ok: true as const, newContent: result.content };
  },

  async inspectJsxElementLayout(
    ctx: AppContext,
    req: { file: string; line: number; column: number; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    return inspectJsxElementLayout(content, req.line, req.column, req.stableId);
  },

  async reorderJsxSibling(
    ctx: AppContext,
    req: { file: string; line: number; column: number; direction: "up" | "down"; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    const result = reorderJsxSibling(content, req.line, req.column, req.direction, req.stableId);
    return writeStructureEdit(ctx, rel, result);
  },

  async reorderJsxChildren(
    ctx: AppContext,
    req: {
      file: string;
      parentLine: number;
      parentColumn: number;
      orderedKeys: string[];
      parentStableId?: string;
    },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    const result = reorderJsxChildrenByKeys(
      content,
      req.parentLine,
      req.parentColumn,
      req.orderedKeys,
      req.parentStableId,
    );
    return writeStructureEdit(ctx, rel, result);
  },

  async insertJsxChild(
    ctx: AppContext,
    req: {
      file: string;
      parentLine: number;
      parentColumn: number;
      tag: string;
      props: Record<string, string | number | boolean>;
      parentStableId?: string;
    },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    const result = insertJsxChild(
      content,
      req.parentLine,
      req.parentColumn,
      req.tag,
      req.props,
      req.parentStableId,
    );
    return writeStructureEdit(ctx, rel, result);
  },

  async deleteJsxElement(
    ctx: AppContext,
    req: { file: string; line: number; column: number; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    const result = deleteJsxElement(content, req.line, req.column, req.stableId);
    return writeStructureEdit(ctx, rel, result);
  },

  async moveJsxToParent(
    ctx: AppContext,
    req: {
      file: string;
      line: number;
      column: number;
      parentLine: number;
      parentColumn: number;
      stableId?: string;
      parentStableId?: string;
    },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readJsxForEdit(full);
    const result = moveJsxToParent(
      content,
      req.line,
      req.column,
      req.parentLine,
      req.parentColumn,
      req.stableId,
      req.parentStableId,
    );
    return writeStructureEdit(ctx, rel, result);
  },
};

export type HandlerName = keyof typeof handlers;

export async function dispatchHandler(
  ctx: AppContext,
  name: HandlerName,
  args: unknown[],
): Promise<unknown> {
  const fn = handlers[name] as (c: AppContext, ...a: unknown[]) => Promise<unknown>;
  return await fn(ctx, ...args);
}
