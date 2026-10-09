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
import {
  commitJsxContent,
  commitJsxOverwrite,
  readProjectTextSerialized,
  type CommitJsxResult,
} from "./project-file-store.ts";
import { scheduleSceneRemountAfterWrite } from "./scene-remount-notify.ts";

export type StructureWriteResult =
  | { ok: true; newContent: string; line?: number; column?: number }
  | { ok: false; error: string; locked?: boolean };

function logRefusedWrite(ctx: AppContext, message: string, opts?: { silent?: boolean }) {
  if (!opts?.silent) console.warn(message);
  void ensurePreviewDev(ctx).then((dev) => {
    if (!opts?.silent) dev.logs.push(message);
  }).catch(() => {});
}

function mapCommitToWriteResult(
  clientContent: string,
  commit: CommitJsxResult,
): WriteProjectFileResult {
  if (!commit.ok) {
    return { written: false, refused: commit.refusedParse, error: commit.error };
  }
  return {
    written: commit.written,
    normalizedContent: commit.content !== clientContent ? commit.content : undefined,
    revision: commit.revision,
  };
}

type StructureMutateResult = {
  ok: boolean;
  content?: string;
  error?: string;
  locked?: boolean;
  line?: number;
  column?: number;
};

async function writeStructureMutation(
  ctx: AppContext,
  relPath: string,
  mutate: (current: string) => StructureMutateResult,
): Promise<StructureWriteResult> {
  const full = resolveProjectPath(ctx.projectRoot, relPath);
  let meta: { line?: number; column?: number } = {};
  const commit = await commitJsxContent(
    full,
    (current) => {
      const result = mutate(current);
      if (!result.ok) {
        return { ok: false as const, error: result.error ?? "Structure edit failed", locked: result.locked };
      }
      meta = { line: result.line, column: result.column };
      return { ok: true as const, content: result.content! };
    },
    (msg) => logRefusedWrite(ctx, msg),
  );
  if (!commit.ok) {
    return { ok: false, error: commit.error, locked: commit.locked };
  }
  if (commit.written) {
    ctx.devSyncMetrics.projectFileWrites++;
    void notifySceneRemountAfterDiskWrite(ctx, full);
  }
  return { ok: true, newContent: commit.content, line: meta.line, column: meta.column };
}

export type WriteProjectFileResult = {
  written: boolean;
  /** Disk text after save (when it differs from the client buffer). */
  normalizedContent?: string;
  revision?: number;
  refused?: boolean;
  error?: string;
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

async function notifySceneRemountAfterDiskWrite(ctx: AppContext, fullPath: string) {
  try {
    const dev = await ensurePreviewDev(ctx);
    scheduleSceneRemountAfterWrite(dev, fullPath);
  } catch {
    /* preview not running */
  }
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
    return await readProjectTextSerialized(full);
  },

  async writeProjectFile(ctx: AppContext, relPath: string, content: string): Promise<WriteProjectFileResult> {
    const full = resolveProjectPath(ctx.projectRoot, relPath);
    const commit = await commitJsxOverwrite(
      full,
      content,
      (msg) => logRefusedWrite(ctx, msg, { silent: true }),
    );
    if (commit.ok && commit.written) {
      ctx.devSyncMetrics.projectFileWrites++;
      void notifySceneRemountAfterDiskWrite(ctx, full);
    }
    return mapCommitToWriteResult(content, commit);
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
    const content = await readProjectTextSerialized(full);
    return inspectJsxElement(content, req.line, req.column, req.stableId);
  },

  async patchJsxProp(ctx: AppContext, req: PatchJsxPropRequest) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const commit = await commitJsxContent(
      full,
      (current) =>
        patchJsxAttribute(
          current,
          req.line,
          req.column,
          req.prop,
          req.value,
          req.stableId,
        ),
      (msg) => logRefusedWrite(ctx, msg),
    );
    if (!commit.ok) {
      return { ok: false as const, error: commit.error, locked: commit.locked };
    }
    if (commit.written) {
      ctx.devSyncMetrics.projectFileWrites++;
      void notifySceneRemountAfterDiskWrite(ctx, full);
    }
    return { ok: true as const, newContent: commit.content };
  },

  async patchJsxProps(
    ctx: AppContext,
    req: {
      file: string;
      line: number;
      column: number;
      stableId?: string;
      props: Record<string, string | number | boolean>;
    },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const commit = await commitJsxContent(
      full,
      (current) => {
        let content = current;
        for (const [prop, value] of Object.entries(req.props)) {
          if (value === undefined) continue;
          const result = patchJsxAttribute(
            content,
            req.line,
            req.column,
            prop,
            value,
            req.stableId,
          );
          if (!result.ok) return result;
          content = result.content;
        }
        return { ok: true as const, content };
      },
      (msg) => logRefusedWrite(ctx, msg),
    );
    if (!commit.ok) {
      return { ok: false as const, error: commit.error, locked: commit.locked };
    }
    if (commit.written) {
      ctx.devSyncMetrics.projectFileWrites++;
      void notifySceneRemountAfterDiskWrite(ctx, full);
    }
    return { ok: true as const, newContent: commit.content };
  },

  async inspectJsxElementLayout(
    ctx: AppContext,
    req: { file: string; line: number; column: number; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await readProjectTextSerialized(full);
    return inspectJsxElementLayout(content, req.line, req.column, req.stableId);
  },

  async reorderJsxSibling(
    ctx: AppContext,
    req: { file: string; line: number; column: number; direction: "up" | "down"; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    return writeStructureMutation(ctx, rel, (current) =>
      reorderJsxSibling(current, req.line, req.column, req.direction, req.stableId));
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
    return writeStructureMutation(ctx, rel, (current) =>
      reorderJsxChildrenByKeys(
        current,
        req.parentLine,
        req.parentColumn,
        req.orderedKeys,
        req.parentStableId,
      ));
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
    return writeStructureMutation(ctx, rel, (current) =>
      insertJsxChild(
        current,
        req.parentLine,
        req.parentColumn,
        req.tag,
        req.props,
        req.parentStableId,
      ));
  },

  async deleteJsxElement(
    ctx: AppContext,
    req: { file: string; line: number; column: number; stableId?: string },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    return writeStructureMutation(ctx, rel, (current) =>
      deleteJsxElement(current, req.line, req.column, req.stableId));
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
    return writeStructureMutation(ctx, rel, (current) =>
      moveJsxToParent(
        current,
        req.line,
        req.column,
        req.parentLine,
        req.parentColumn,
        req.stableId,
        req.parentStableId,
      ));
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
