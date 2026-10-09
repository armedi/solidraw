import { join, relative, resolve } from "@std/path";
import type { PatchJsxPropRequest, ProjectUiState } from "../bindings.d.ts";
import { listProjectFiles, resolveProjectPath } from "./project-files.ts";
import {
  startProjectDevServer,
  stopProjectDevServer,
  type DevServerHandle,
} from "./project-dev.ts";
import { patchJsxAttribute } from "./patch-jsx.ts";
import { inspectJsxElement } from "./inspect-jsx.ts";
import { loadUiState, saveUiState } from "./ui-state.ts";

export type AppContext = {
  repoRoot: string;
  projectRoot: string;
  projectDev: DevServerHandle | null;
};

export function createContext(repoRoot: string, initialProject: string): AppContext {
  return {
    repoRoot,
    projectRoot: resolve(initialProject),
    projectDev: null,
  };
}

export async function restartProjectDev(ctx: AppContext) {
  await stopProjectDevServer(ctx.projectDev);
  ctx.projectDev = await startProjectDevServer(ctx.projectRoot, ctx.repoRoot);
}

async function ensureProjectDev(ctx: AppContext) {
  if (!ctx.projectDev) await restartProjectDev(ctx);
  return ctx.projectDev!;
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
    await restartProjectDev(ctx);
    return ctx.projectRoot;
  },

  async listProjectFiles(ctx: AppContext) {
    return listProjectFiles(ctx.projectRoot);
  },

  async readProjectFile(ctx: AppContext, relPath: string) {
    const full = resolveProjectPath(ctx.projectRoot, relPath);
    return await Deno.readTextFile(full);
  },

  async writeProjectFile(ctx: AppContext, relPath: string, content: string) {
    const full = resolveProjectPath(ctx.projectRoot, relPath);
    await Deno.writeTextFile(full, content);
  },

  async getPreviewUrl(ctx: AppContext) {
    const dev = await ensureProjectDev(ctx);
    return `${dev.url}/preview.html`;
  },

  async getDevServerLog(ctx: AppContext) {
    const dev = await ensureProjectDev(ctx);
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
    req: { file: string; line: number; column: number },
  ) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const content = await Deno.readTextFile(full);
    return inspectJsxElement(content, req.line, req.column);
  },

  async patchJsxProp(ctx: AppContext, req: PatchJsxPropRequest) {
    const rel = normalizeProjectFile(ctx, req.file);
    const full = resolveProjectPath(ctx.projectRoot, rel);
    const original = await Deno.readTextFile(full);
    const result = patchJsxAttribute(original, req.line, req.column, req.prop, req.value);
    if (!result.ok) {
      return { ok: false as const, error: result.error, locked: result.locked };
    }
    await Deno.writeTextFile(full, result.content);
    return { ok: true as const, newContent: result.content };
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
