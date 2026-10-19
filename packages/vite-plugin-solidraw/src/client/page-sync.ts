import { PageRecordType, type Editor, type TLPage, type TLPageId } from "tldraw";
import type { PageSpec } from "../server/pages.ts";

export type SolidrawPageSpec = Pick<PageSpec, "name" | "modulePath" | "tldrawIdKey">;

function pageId(spec: SolidrawPageSpec): TLPageId {
  return PageRecordType.createId(spec.tldrawIdKey) as TLPageId;
}

function metaModulePath(page: TLPage): string | undefined {
  const m = page.meta?.solidrawModulePath;
  return typeof m === "string" ? m : undefined;
}

function metaPageId(page: TLPage): string | undefined {
  const m = page.meta?.solidrawPageId;
  return typeof m === "string" ? m : undefined;
}

function findExistingPage(editor: Editor, spec: SolidrawPageSpec): TLPage | undefined {
  const byTldrawId = editor.getPage(pageId(spec));
  if (byTldrawId) return byTldrawId;
  for (const p of editor.getPages()) {
    if (metaPageId(p) === spec.tldrawIdKey) return p;
  }
  for (const p of editor.getPages()) {
    if (metaModulePath(p) === spec.modulePath) return p;
  }
  return undefined;
}

/** Align tldraw document pages with the filesystem manifest (stable ids from `@solidraw-page-id`). */
export function syncTldrawPagesFromManifest(editor: Editor, manifest: SolidrawPageSpec[], opts?: { selectModulePath?: string }) {
  const wantByPath = new Map(manifest.map((p) => [p.modulePath, p]));
  const wantById = new Map(manifest.map((p) => [p.tldrawIdKey, p]));

  editor.run(() => {
    for (const spec of manifest) {
      const id = pageId(spec);
      const existing = findExistingPage(editor, spec);
      if (!existing) {
        editor.createPage({
          id,
          name: spec.name,
          meta: { solidrawModulePath: spec.modulePath, solidrawPageId: spec.tldrawIdKey },
        });
        continue;
      }
      if (existing.id !== id) {
        editor.updatePage({
          id: existing.id,
          meta: { ...existing.meta, solidrawPageId: spec.tldrawIdKey, solidrawModulePath: spec.modulePath },
        });
      } else {
        if (existing.name !== spec.name) editor.updatePage({ id: existing.id, name: spec.name });
        if (metaModulePath(existing) !== spec.modulePath || metaPageId(existing) !== spec.tldrawIdKey) {
          editor.updatePage({
            id: existing.id,
            meta: { ...existing.meta, solidrawModulePath: spec.modulePath, solidrawPageId: spec.tldrawIdKey },
          });
        }
      }
    }

    for (const p of [...editor.getPages()]) {
      const pid = metaPageId(p);
      const mod = metaModulePath(p);
      if (pid && wantById.has(pid)) continue;
      if (mod && wantByPath.has(mod)) continue;
      if (pid || mod) editor.deletePage(p.id);
      else if (manifest.length > 0) editor.deletePage(p.id);
    }

    const defaultPage = manifest[0];
    if (defaultPage) {
      const target =
        (opts?.selectModulePath ? manifest.find((m) => m.modulePath === opts.selectModulePath) : undefined) ??
        defaultPage;
      const existing = findExistingPage(editor, target);
      editor.setCurrentPage(existing?.id ?? pageId(target));
    }
  });
}

export function modulePathForCurrentPage(editor: Editor): string | null {
  const cur = editor.getCurrentPage();
  return cur ? metaModulePath(cur) ?? null : null;
}

export function tldrawPageIdForModule(editor: Editor, modulePath: string): TLPageId | null {
  for (const p of editor.getPages()) {
    if (metaModulePath(p) === modulePath) return p.id;
  }
  return null;
}

export function currentPageSpec(editor: Editor, manifest: SolidrawPageSpec[]): SolidrawPageSpec | null {
  const mod = modulePathForCurrentPage(editor);
  if (!mod) return manifest[0] ?? null;
  return manifest.find((p) => p.modulePath === mod) ?? null;
}

export type PageMutationHandlers = {
  onUserCreatePage: (name: string) => Promise<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>;
  onUserRenamePage: (modulePath: string, name: string) => Promise<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>;
  onUserDeletePage: (modulePath: string) => Promise<{ ok: boolean; error?: string }>;
};

let syncingFromRemote = false;

export function wirePageFilesystemSync(editor: Editor, handlers: PageMutationHandlers & { resyncFromServer: () => Promise<void> }) {
  editor.sideEffects.registerAfterCreateHandler("page", (page, source) => {
    if (source !== "user" || syncingFromRemote) return;
    if (metaModulePath(page)) return;
    void handlers.onUserCreatePage(page.name).then(async (res) => {
      if (!res.ok) {
        runRemotePageSync(editor, () => editor.deletePage(page.id));
        return;
      }
      await handlers.resyncFromServer();
    });
  });

  editor.sideEffects.registerAfterChangeHandler("page", (prev, next, source) => {
    if (source !== "user" || syncingFromRemote) return;
    const mod = metaModulePath(next);
    if (!mod || prev.name === next.name) return;
    void handlers.onUserRenamePage(mod, next.name).then(async (res) => {
      if (res.ok) await handlers.resyncFromServer();
      else runRemotePageSync(editor, () => editor.updatePage({ id: next.id, name: prev.name }));
    });
  });

  editor.sideEffects.registerAfterDeleteHandler("page", (page, source) => {
    if (source !== "user" || syncingFromRemote) return;
    const mod = metaModulePath(page);
    if (!mod) return;
    void handlers.onUserDeletePage(mod);
  });
}

export function runRemotePageSync(editor: Editor, fn: () => void) {
  syncingFromRemote = true;
  try {
    fn();
  } finally {
    syncingFromRemote = false;
  }
}

export async function apiPost<T>(apiBase: string, method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${apiBase}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as T;
}
