import {
  PageRecordType,
  type Editor,
  type TLPage,
  type TLPageId,
} from "tldraw";
import { getIndexAbove, getIndexBelow, type IndexKey } from "@tldraw/editor";
import type { PageSpec } from "../server/pages.ts";

export type SolidrawPageSpec = Pick<PageSpec, "name" | "slug" | "modulePath" | "tldrawIdKey">;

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

function metaPageSlug(page: TLPage): string | undefined {
  const m = page.meta?.solidrawPageSlug;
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

function pageMetaForSpec(spec: SolidrawPageSpec) {
  return {
    solidrawModulePath: spec.modulePath,
    solidrawPageId: spec.tldrawIdKey,
    solidrawPageSlug: spec.slug,
  };
}

/** Reassign tldraw page indices to match manifest slug order (without firing user reorder write-back). */
export function reorderTldrawPagesToMatchManifest(editor: Editor, manifest: SolidrawPageSpec[]) {
  const pages = editor.getPages();
  if (pages.length === 0) return;

  let below: IndexKey | undefined;
  for (const spec of manifest) {
    const existing = findExistingPage(editor, spec);
    if (!existing) continue;
    let index: IndexKey;
    if (below === undefined) {
      index = getIndexBelow(pages[0]!.index);
    } else {
      index = getIndexAbove(below);
    }
    if (existing.index !== index) {
      editor.updatePage({ id: existing.id, index });
    }
    below = index;
  }
}

/** Slug order from current tldraw tab order (pages with filesystem backing only). */
export function slugOrderFromEditorPages(editor: Editor): string[] {
  const slugs: string[] = [];
  for (const p of editor.getPages()) {
    const slug = metaPageSlug(p);
    if (slug) slugs.push(slug);
  }
  return slugs;
}

/** Align tldraw document pages with the filesystem manifest (stable ids from `@solidraw-page-id`). */
export function syncTldrawPagesFromManifest(editor: Editor, manifest: SolidrawPageSpec[], opts?: { selectModulePath?: string }) {
  const wantByPath = new Map(manifest.map((p) => [p.modulePath, p]));
  const wantById = new Map(manifest.map((p) => [p.tldrawIdKey, p]));

  syncingFromRemote = true;
  try {
  editor.run(() => {
    for (const spec of manifest) {
      const id = pageId(spec);
      const existing = findExistingPage(editor, spec);
      const meta = pageMetaForSpec(spec);
      if (!existing) {
        editor.createPage({
          id,
          name: spec.name,
          meta,
        });
        continue;
      }
      if (existing.id !== id) {
        editor.updatePage({
          id: existing.id,
          meta: { ...existing.meta, ...meta },
        });
      } else {
        if (
          metaModulePath(existing) !== spec.modulePath ||
          metaPageId(existing) !== spec.tldrawIdKey ||
          metaPageSlug(existing) !== spec.slug
        ) {
          editor.updatePage({
            id: existing.id,
            meta: { ...existing.meta, ...meta },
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

    // tldraw's createPage dedupes names against pages that exist at that moment
    // (e.g. its default "Page 1", deleted above), so apply declared names last.
    for (const spec of manifest) {
      const existing = findExistingPage(editor, spec);
      if (existing && existing.name !== spec.name) editor.updatePage({ id: existing.id, name: spec.name });
    }

    reorderTldrawPagesToMatchManifest(editor, manifest);

    const defaultPage = manifest[0];
    if (defaultPage) {
      const target =
        (opts?.selectModulePath ? manifest.find((m) => m.modulePath === opts.selectModulePath) : undefined) ??
        defaultPage;
      const existing = findExistingPage(editor, target);
      const targetId = existing?.id ?? pageId(target);
      // setCurrentPage always completes the active interaction, so a manifest
      // refresh (any source write) re-selecting the same page would end a drag
      // in progress. Only switch when the page actually changes.
      if (editor.getCurrentPageId() !== targetId) editor.setCurrentPage(targetId);
    }
  }, { history: "ignore", ignoreShapeLock: true });
  } finally {
    syncingFromRemote = false;
  }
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
  onUserCreatePage: (name: string, insertIndex?: number) => Promise<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>;
  onUserRenamePage: (modulePath: string, name: string) => Promise<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>;
  onUserDeletePage: (modulePath: string) => Promise<{ ok: boolean; error?: string }>;
  onUserReorderPages: (slugs: string[]) => Promise<{ ok: boolean; locked?: boolean; error?: string }>;
};

let syncingFromRemote = false;

export function wirePageFilesystemSync(
  editor: Editor,
  handlers: PageMutationHandlers & {
    resyncFromServer: () => Promise<void>;
    orderLocked: () => boolean;
  },
) {
  editor.sideEffects.registerAfterCreateHandler("page", (page, source) => {
    if (source !== "user" || syncingFromRemote) return;
    if (metaModulePath(page)) return;
    const insertIndex = editor.getPages().findIndex((p) => p.id === page.id);
    void handlers.onUserCreatePage(page.name, insertIndex >= 0 ? insertIndex : undefined).then(async (res) => {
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

    if (mod && prev.name !== next.name) {
      void handlers.onUserRenamePage(mod, next.name).then(async (res) => {
        if (res.ok) await handlers.resyncFromServer();
        else runRemotePageSync(editor, () => editor.updatePage({ id: next.id, name: prev.name }));
      });
      return;
    }

    if (prev.index !== next.index && mod) {
      if (handlers.orderLocked()) {
        console.warn("[solidraw] pages/_meta order is not a static string array; canvas page reorder is locked.");
        runRemotePageSync(editor, () => editor.updatePage({ id: next.id, index: prev.index }));
        return;
      }
      const slugs = slugOrderFromEditorPages(editor);
      if (slugs.length === 0) return;
      void handlers.onUserReorderPages(slugs).then(async (res) => {
        if (res.ok) await handlers.resyncFromServer();
        else if (res.locked) {
          console.warn("[solidraw] pages/_meta order is not a static string array; canvas page reorder is locked.");
          runRemotePageSync(editor, () => editor.updatePage({ id: next.id, index: prev.index }));
        } else {
          runRemotePageSync(editor, () => editor.updatePage({ id: next.id, index: prev.index }));
        }
      });
    }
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
