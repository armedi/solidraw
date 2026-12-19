import { useCallback, useEffect, useRef, useState } from "react";
import {
  AssetRecordType,
  getAssetInfo,
  getHashForBuffer,
  Tldraw,
  type Editor,
} from "tldraw";
import {
  beginSuppressIncrementalSync,
  commitStructuralRemovals,
  convertDisplayedDiagram,
  endSuppressIncrementalSync,
  fallbackRemount,
  getLastReconcileStats,
  mountScene,
  onReconcile,
  hotRefreshEntryScene,
  runFlowLayout,
  setEditor as setRendererEditor,
  shapeLayout,
  unmountScene,
} from "vite-plugin-solidraw/renderer";
import { clearCanvasOrderSnapshot, setCanvasSyncEntryFile, SOURCE_EDIT_REFUSED_KEY, wireCanvasToCode } from "./canvas-sync.ts";
import { MermaidShapeUtil } from "./MermaidShapeUtil.tsx";
import { TableShapeUtil } from "./TableShapeUtil.tsx";
import { StackShapeUtil } from "./StackShapeUtil.tsx";
import { MermaidConvertToolbar, solidrawUiComponents } from "./mermaid-convert-action.tsx";
import { AutoLayoutToolbar } from "./auto-layout-action.tsx";
import { installMermaidClipboard } from "./mermaid-clipboard.ts";
import {
  exposeSolidrawSyncMetricsOnWindow,
  metrics,
  recordBatchStats,
} from "./solidraw-sync-metrics.ts";
import {
  apiPost,
  currentPageSpec,
  modulePathForCurrentPage,
  runRemotePageSync,
  syncTldrawPagesFromManifest,
  wirePageFilesystemSync,
  type SolidrawPageSpec,
} from "./page-sync.ts";

export type HotContext = {
  on: (event: string, cb: (data: unknown) => void) => void;
};

export type SolidrawClientOptions = {
  apiBase?: string;
  hot?: HotContext;
  /** Filesystem page manifest (from the Vite plugin). */
  pages?: SolidrawPageSpec[];
  /** When true, `pages/_meta` order is not a static string array — canvas reorder is locked. */
  pagesOrderLocked?: boolean;
  /** Root-relative module path of the page to show on first boot. */
  initialPage?: string;
  /** Dynamic import of a page module by root-relative path. */
  loadPageModule?: (modulePath: string, cacheBust?: number) => Promise<{ default?: () => unknown }>;
  /** @deprecated Single-entry mode; use `pages` instead. */
  getScene?: () => (() => unknown) | undefined;
  loadScene?: (t?: number) => Promise<{ default?: () => unknown }>;
  sceneModuleUrl?: string;
};

const errorStyle: React.CSSProperties = {
  position: "absolute",
  zIndex: 1000,
  left: "50%",
  transform: "translateX(-50%)",
  bottom: 64,
  maxWidth: "min(720px, 90vw)",
  padding: "8px 12px",
  borderRadius: 8,
  background: "rgba(140, 20, 20, 0.92)",
  color: "white",
  font: "12px/1.4 ui-monospace, monospace",
  whiteSpace: "pre-wrap",
  pointerEvents: "none",
};
const shapeUtils = [MermaidShapeUtil, TableShapeUtil, StackShapeUtil];

/** The SoliDraw page: tldraw with its default UI, driven by the user's Solid scene. */
export function DesignSurface({ options }: { options: SolidrawClientOptions }) {
  const [editor, setEd] = useState<Editor | null>(null);
  /** A refused canvas edit stays visible until the next accepted edit. A refusal
   * that had to reload the page is handed over once through sessionStorage. */
  const refusalRef = useRef<string | null>(null);
  const [sceneError, setSceneError] = useState<string | null>(() => {
    refusalRef.current = sessionStorage.getItem(SOURCE_EDIT_REFUSED_KEY);
    sessionStorage.removeItem(SOURCE_EDIT_REFUSED_KEY);
    return refusalRef.current;
  });
  const pagesRef = useRef<SolidrawPageSpec[]>(options.pages ?? []);
  const orderLockedRef = useRef(!!options.pagesOrderLocked);
  const editorRef = useRef<Editor | null>(null);
  const sceneBootedRef = useRef(false);
  const apiBase = options.apiBase ?? "/__solidraw/api";
  const legacyEntryRel = options.sceneModuleUrl?.replace(/^\//, "") ?? null;
  const sceneEntryRelRef = useRef<string | null>(legacyEntryRel);
  /**
   * Monotonic token for page-scene loads. A page module is fetched asynchronously,
   * so two page switches (or a switch during boot) can complete out of order. Only
   * the newest request may replace the live scene; an older load that resolves
   * late must not unmount it and mount the wrong page.
   */
  const pageMountGenRef = useRef(0);

  const loadPageScene = useCallback(
    async (modulePath: string, cacheBust?: number) => {
      if (options.loadPageModule) {
        const mod = await options.loadPageModule(modulePath, cacheBust);
        const Scene = mod.default;
        if (typeof Scene !== "function") throw new Error(`${modulePath} has no default export component`);
        return Scene;
      }
      if (options.loadScene && legacyEntryRel && modulePath === legacyEntryRel) {
        const mod = await options.loadScene(cacheBust);
        const Scene = mod.default;
        if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
        return Scene;
      }
      throw new Error(`No loader for page module ${modulePath}`);
    },
    [options, legacyEntryRel],
  );

  const mountCurrentPageScene = useCallback(
    async (reason: "mount" | "fallback" = "mount", cacheBust?: number) => {
      const rel = sceneEntryRelRef.current;
      if (!rel) return;
      const gen = ++pageMountGenRef.current;
      // Load before touching the canvas: a module that fails to import (a transient
      // dev-server error, a broken page) must leave the page that is already shown,
      // not an empty one. This is the same rule the renderer applies to a scene that
      // throws while rendering.
      let Scene: () => unknown;
      try {
        Scene = await loadPageScene(rel, cacheBust);
      } catch (first) {
        // A page module request can fail transiently — the dep optimizer restarting,
        // a reload triggered by the import, a build just finishing. Retry once before
        // giving up, otherwise a page opened at that moment stays empty.
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (gen !== pageMountGenRef.current) return;
        Scene = await loadPageScene(rel, cacheBust);
      }
      // A newer switch started while this module was loading; it owns the canvas.
      if (gen !== pageMountGenRef.current) return;
      unmountScene();
      mountScene(() => Scene, reason);
      setSceneError(refusalRef.current);
    },
    [loadPageScene],
  );

  const refreshPagesFromServer = useCallback(async () => {
    const ed = editorRef.current;
    if (!ed || !options.pages) return;
    const json = await apiPost<{ ok: boolean; pages?: SolidrawPageSpec[]; orderLocked?: boolean }>(apiBase, "listPages", {});
    if (!json.ok || !json.pages) return;
    pagesRef.current = json.pages;
    orderLockedRef.current = !!json.orderLocked;
    const keep = modulePathForCurrentPage(ed);
    runRemotePageSync(ed, () => syncTldrawPagesFromManifest(ed, json.pages!, { selectModulePath: keep ?? undefined }));
    const spec = currentPageSpec(ed, json.pages);
    if (spec && spec.modulePath !== sceneEntryRelRef.current) {
      const previousMod = sceneEntryRelRef.current;
      sceneEntryRelRef.current = spec.modulePath;
      setCanvasSyncEntryFile(spec.modulePath);
      try {
        await mountCurrentPageScene("fallback");
      } catch (e) {
        if (sceneEntryRelRef.current === spec.modulePath) {
          sceneEntryRelRef.current = previousMod;
          setCanvasSyncEntryFile(previousMod);
        }
        throw e;
      }
    }
  }, [apiBase, mountCurrentPageScene, options.pages]);

  useEffect(() => {
    if (!editor) return;
    let cancelled = false;
    const refuseSourceEdit = (event: Event) => {
      refusalRef.current = (event as CustomEvent<string>).detail;
      setSceneError(refusalRef.current);
    };
    const acceptSourceEdit = () => {
      if (!refusalRef.current) return;
      refusalRef.current = null;
      setSceneError(null);
    };
    window.addEventListener("solidraw:source-edit-refused", refuseSourceEdit);
    window.addEventListener("solidraw:source-edit-accepted", acceptSourceEdit);

    const resolveLegacyScene = async () => {
      if (options.getScene) {
        const Scene = options.getScene();
        if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
        return Scene;
      }
      const mod = await options.loadScene!();
      const Scene = mod.default;
      if (typeof Scene !== "function") throw new Error("Scene entry has no default export component");
      return Scene;
    };

    const boot = async () => {
      if (options.pages?.length) return;
      const mount = () => {
        if (options.getScene) {
          mountScene(() => options.getScene!() as () => unknown, "mount");
        } else {
          void resolveLegacyScene().then((Scene) => mountScene(() => Scene, "mount"));
        }
        setSceneError(refusalRef.current);
        requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 0 } }));
      };
      void (options.getScene ? Promise.resolve(mount()) : resolveLegacyScene().then(() => mount())).catch((e) => {
        console.error("[solidraw] scene load failed", e);
        setSceneError(e instanceof Error ? e.message : String(e));
      });
    };

    void boot().catch((e) => {
      console.error("[solidraw] boot failed", e);
      setSceneError(e instanceof Error ? e.message : String(e));
    });

    const offReconcile = onReconcile((stats, reason) => {
      if (reason === "mount") {
        metrics.reconcileCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        return;
      }
      if (reason === "fallback") {
        metrics.fallbackRemountCount++;
        metrics.reconcileCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        return;
      }
      if (reason === "hmr") {
        metrics.hmrBatchCount++;
        metrics.shapesCreated += stats.created;
        metrics.shapesUpdated += stats.updated;
        metrics.shapesDeleted += stats.deleted;
        metrics.lastBatchReasons.push(reason);
        return;
      }
      recordBatchStats(stats, reason);
    });

    const win = window as unknown as Record<string, unknown>;
    // Only the newest in-flight load may touch the canvas. A same-URL refresh
    // started before a child module's cache-busted reimport must not apply
    // afterwards and put the pre-edit tree back.
    let sceneLoadGen = 0;
    const loadLatestScene = (cb: (Scene: () => unknown) => void, cacheBust?: number) => {
      const gen = ++sceneLoadGen;
      const rel = sceneEntryRelRef.current;
      const apply = (Scene: () => unknown) => {
        if (cancelled || gen !== sceneLoadGen) return;
        cb(Scene);
      };
      // Entry-file HMR must import the same URL Vite hot-updates. A cache-busted
      // `?t=` import is a second module instance; remounting it detaches
      // native refresh, so the next disk edit never reaches the canvas.
      // Child-file structural refreshes pass a cache bust so the page reimports
      // the updated module from disk.
      if (rel && options.pages) {
        void loadPageScene(rel, cacheBust)
          .then(apply)
          .catch((e) => {
            console.error("[solidraw] scene reload failed", e);
            setSceneError(e instanceof Error ? e.message : String(e));
          });
        return;
      }
      if (options.loadScene) {
        void options.loadScene(cacheBust)
          .then((mod) => apply((mod as { default: () => unknown }).default))
          .catch((e) => {
            console.error("[solidraw] scene reload failed", e);
            setSceneError(e instanceof Error ? e.message : String(e));
          });
        return;
      }
      if (options.getScene) apply(options.getScene() as () => unknown);
    };
    const entryHotRefreshOpts = () => (options.pages?.length ? { preserveInstanceKeys: true } : undefined);
    let childStructuralTimer: ReturnType<typeof setTimeout> | null = null;
    const runChildStructuralRefreshNow = () => {
      metrics.pendingStructuralRefreshTs = null;
      loadLatestScene((Scene) => {
        hotRefreshEntryScene(() => Scene, entryHotRefreshOpts());
        commitStructuralRemovals();
        clearCanvasOrderSnapshot();
      }, Date.now());
    };
    win.__solidrawRefreshScene = () => {
      if (cancelled) return;
      // Group wrap (and the test's follow-up refresh) used to cancel the
      // cache-busted child reload and render the entry URL, which still had
      // the previous child module. The new `<group>` stayed on disk and the
      // provisional tldraw group was already deleted, so the canvas never
      // showed it. A pending child reload must win, and an older load must
      // not apply after it.
      if (childStructuralTimer != null || metrics.pendingStructuralRefreshTs != null) {
        if (childStructuralTimer) {
          clearTimeout(childStructuralTimer);
          childStructuralTimer = null;
        }
        runChildStructuralRefreshNow();
        return;
      }
      loadLatestScene((Scene) => hotRefreshEntryScene(() => Scene, entryHotRefreshOpts()));
    };
    win.__solidrawHmrInvalidate = () => {
      if (cancelled) return;
      loadLatestScene((Scene) => fallbackRemount(() => Scene));
    };

    let lastEntryRefreshTs = -1;
    // One entry refresh per pending update cycle. Several scene-changed events
    // can arrive before Vite's afterUpdate (two quick writes): each used to
    // begin a suppression while afterUpdate ended one, leaving incremental
    // sync paused for good; and the last event's flags replaced the earlier
    // ones, so the refresh the suppression was waiting for never ran.
    let pendingEntryRefresh: { hot: boolean; order: boolean } | null = null;
    const runChildStructuralRefreshWhenIdle = () => {
      if (cancelled) return;
      const ed = win.__solidrawEditor as { inputs: { isPointing: boolean; isDragging: boolean }; getEditingShapeId: () => unknown } | undefined;
      const g = globalThis as typeof globalThis & {
        __solidrawCanvasSyncFlushing?: () => boolean;
        __solidrawCanvasSyncFlushScheduled?: () => boolean;
        __solidrawGroupWrapBusy?: () => boolean;
      };
      /** Only block on an in-flight flush or group wrap — not a debounced flush timer (Counter ticks). */
      const waitingForScene = (win.__solidrawCanvasSyncWaitingForScene as boolean | undefined) ?? false;
      const canvasBusy = !waitingForScene && (g.__solidrawCanvasSyncFlushing?.() || g.__solidrawGroupWrapBusy?.() || false);
      if (
        canvasBusy ||
        ed?.inputs.isPointing ||
        ed?.inputs.isDragging ||
        ed?.getEditingShapeId()
      ) {
        childStructuralTimer = setTimeout(runChildStructuralRefreshWhenIdle, 120);
        return;
      }
      childStructuralTimer = null;
      runChildStructuralRefreshNow();
    };
    win.__solidrawChildStructuralRefreshPending = () => childStructuralTimer !== null;
    const scheduleChildStructuralRefresh = () => {
      if (childStructuralTimer) clearTimeout(childStructuralTimer);
      const pending =
        (globalThis as typeof globalThis & { __solidrawPendingProvisionals?: () => number }).__solidrawPendingProvisionals?.() ??
        0;
      const delayMs = pending > 0 ? 120 : 400;
      childStructuralTimer = setTimeout(runChildStructuralRefreshWhenIdle, delayMs);
    };
    win.__solidrawScheduleChildStructuralRefresh = scheduleChildStructuralRefresh;
    const applyEntrySceneRefresh = (ts: number, preserveInstanceKeys: boolean) => {
      if (ts === lastEntryRefreshTs) return;
      lastEntryRefreshTs = ts;
      metrics.pendingEntryLoadTs = null;
      const run = (Scene: () => unknown) => {
        if (typeof Scene !== "function") return;
        hotRefreshEntryScene(() => Scene, preserveInstanceKeys ? { preserveInstanceKeys: true } : undefined);
        commitStructuralRemovals();
        clearCanvasOrderSnapshot();
      };
      loadLatestScene((Scene) => run(Scene));
    };

    options.hot?.on("solidraw:scene-changed", (raw) => {
      const data = raw as {
        revision: number;
        file: string;
        ts: number;
        entryHotRefresh?: boolean;
        entryOrderRefresh?: boolean;
        sceneStructuralRefresh?: boolean;
      };
      metrics.sceneChangeEvents++;
      metrics.lastRevision = data.revision;
      metrics.pendingSaveFile = data.file;
      metrics.lastBatchReasons = [];
      metrics.entryHotRefresh = !!data.entryHotRefresh;
      metrics.entryOrderRefresh = !!data.entryOrderRefresh;
      metrics.sceneStructuralRefresh = !!data.sceneStructuralRefresh;
      if (data.sceneStructuralRefresh) {
        const entryRel = sceneEntryRelRef.current;
        const isEntry = !!entryRel && data.file === entryRel;
        if (isEntry) {
          metrics.pendingStructuralRefreshTs = null;
          if (childStructuralTimer) {
            clearTimeout(childStructuralTimer);
            childStructuralTimer = null;
          }
        } else {
          metrics.pendingStructuralRefreshTs = data.ts;
          if (entryRel) scheduleChildStructuralRefresh();
        }
      }
      const entryRel = sceneEntryRelRef.current;
      if (entryRel && data.file === entryRel) {
        metrics.pendingEntryLoadTs = data.ts;
        if (data.entryHotRefresh || data.entryOrderRefresh) {
          if (!pendingEntryRefresh) {
            beginSuppressIncrementalSync();
            pendingEntryRefresh = { hot: false, order: false };
          }
          pendingEntryRefresh.hot ||= !!data.entryHotRefresh;
          pendingEntryRefresh.order ||= !!data.entryOrderRefresh;
        }
      }
    });
    options.hot?.on("solidraw:pages-changed", () => {
      void refreshPagesFromServer().catch((e) => {
        console.error("[solidraw] page scene mount failed", e);
        setSceneError(e instanceof Error ? e.message : String(e));
      });
    });
    options.hot?.on("solidraw:scene-error", (raw) => {
      const data = raw as { file: string; message: string };
      metrics.sceneErrors++;
      setSceneError(`${data.file}: ${data.message}`);
    });
    options.hot?.on("solidraw:scene-error-cleared", () => setSceneError(refusalRef.current));

    const hot = options.hot as (HotContext & { on?: (event: string, cb: (payload: unknown) => void) => void }) | undefined;
    hot?.on?.("vite:beforeUpdate", (raw) => {
      const payload = raw as { updates?: Array<{ path?: string }> };
      metrics.lastHotUpdateFiles = (payload.updates ?? []).map((u) => u.path ?? "").filter(Boolean);
      const entryRel = sceneEntryRelRef.current;
      const matchesEntry = (p: string) => {
        if (!entryRel) return false;
        const s = p.replace(/^\//, "");
        if (s === entryRel) return true;
        return s.endsWith(`/${entryRel}`) || s.endsWith(`\\${entryRel}`);
      };
      metrics.pendingEntryHmr = !!entryRel && metrics.lastHotUpdateFiles.some(matchesEntry);
    });
    hot?.on?.("vite:afterUpdate", () => {
      queueMicrotask(() => {
        queueMicrotask(() => {
          try {
            const ts = metrics.pendingEntryLoadTs;
            if (ts != null && metrics.pendingEntryHmr && pendingEntryRefresh?.hot) {
              applyEntrySceneRefresh(ts, false);
              return;
            }
            if (ts != null && metrics.pendingEntryHmr && pendingEntryRefresh?.order) {
              applyEntrySceneRefresh(ts, true);
              return;
            }
            commitStructuralRemovals();
          } finally {
            metrics.pendingEntryLoadTs = null;
            metrics.pendingEntryHmr = false;
            metrics.entryHotRefresh = false;
            metrics.entryOrderRefresh = false;
            if (pendingEntryRefresh) {
              endSuppressIncrementalSync();
              pendingEntryRefresh = null;
            }
          }
        });
      });
    });

    let lastPageId = editor.getCurrentPageId();
    const offPage = editor.store.listen(() => {
      if (cancelled || !options.pages) return;
      const id = editor.getCurrentPageId();
      if (id === lastPageId) return;
      lastPageId = id;
      // Keep an explicit `?page=` URL in step with the active tab, so a refresh
      // returns to the page the user is looking at instead of the boot page.
      const params = new URLSearchParams(window.location.search);
      if (params.has("page")) {
        // The live manifest: a page created after boot is not in `options.pages`.
        const active = currentPageSpec(editor, pagesRef.current);
        if (active) {
          params.set("page", active.slug);
          window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}${window.location.hash}`);
        }
      }
      const nextMod = modulePathForCurrentPage(editor);
      if (nextMod && nextMod !== sceneEntryRelRef.current) {
        const previousMod = sceneEntryRelRef.current;
        sceneEntryRelRef.current = nextMod;
        setCanvasSyncEntryFile(nextMod);
        // `mountCurrentPageScene` loads the module before replacing the live scene,
        // so a failed import leaves the previous page on the canvas.
        mountCurrentPageScene("fallback")
          .then(() => {
            requestAnimationFrame(() => editor.zoomToFit({ animation: { duration: 0 } }));
          })
          .catch((e) => {
            // Nothing was mounted: keep writing edits to the page that is still shown.
            if (sceneEntryRelRef.current === nextMod) {
              sceneEntryRelRef.current = previousMod;
              setCanvasSyncEntryFile(previousMod);
            }
            console.error("[solidraw] page scene mount failed", e);
            setSceneError(e instanceof Error ? e.message : String(e));
          });
      }
    });

    return () => {
      cancelled = true;
      window.removeEventListener("solidraw:source-edit-refused", refuseSourceEdit);
      window.removeEventListener("solidraw:source-edit-accepted", acceptSourceEdit);
      offReconcile();
      offPage();
      unmountScene();
      delete win.__solidrawHmrInvalidate;
      delete win.__solidrawRefreshScene;
      delete win.__solidrawScheduleChildStructuralRefresh;
      delete win.__solidrawChildStructuralRefreshPending;
    };
  }, [editor, options, apiBase, loadPageScene, mountCurrentPageScene, refreshPagesFromServer]);

  return (
    <div style={{ position: "fixed", inset: 0 }}>
      <Tldraw
        shapeUtils={shapeUtils}
        components={solidrawUiComponents}
        onMount={(ed) => {
          editorRef.current = ed;
          setRendererEditor(ed);
          const win = window as unknown as Record<string, unknown>;
          win.__solidrawEditor = ed;
          win.__solidrawLastReconcile = getLastReconcileStats;
          win.__solidrawShapeLayout = shapeLayout;
          win.__solidrawRunFlowLayout = () => runFlowLayout(ed);
          // T3 test/debug seam: freeze the displayed Pele picture into native
          // ConvertedNode[] without touching source or history.
          win.__solidrawConvertDiagram = (shapeId: string) => convertDisplayedDiagram(ed, shapeId as never);
          // Paint-fidelity test seam: expose the raw tldraw theme, not the
          // converter's interpretation of it.
          win.__solidrawConvertTheme = () => ed.getCurrentTheme().colors[ed.getColorMode()];
          exposeSolidrawSyncMetricsOnWindow();
          wireCanvasToCode(ed, sceneEntryRelRef.current);
          if (options.pages?.length && !sceneBootedRef.current) {
            sceneBootedRef.current = true;
            pagesRef.current = options.pages;
            const restorePage = sessionStorage.getItem("solidraw:restore-page") ?? undefined;
            sessionStorage.removeItem("solidraw:restore-page");
            // Priority: the editor's internal reload handover, then an explicit
            // `?page=` URL, then the server-configured `--page`, then the first
            // page. URL matching mirrors `export --page`: slug, display name,
            // then module path.
            const queryPage = new URLSearchParams(window.location.search).get("page");
            const queryModule =
              queryPage === null
                ? undefined
                : (options.pages.find((p) => p.slug === queryPage) ??
                    options.pages.find((p) => p.name === queryPage) ??
                    options.pages.find((p) => p.modulePath === queryPage))?.modulePath;
            const initialPage = restorePage ?? queryModule ?? options.initialPage;
            runRemotePageSync(ed, () => syncTldrawPagesFromManifest(ed, options.pages!, { selectModulePath: initialPage }));
            const spec = currentPageSpec(ed, options.pages) ?? options.pages[0]!;
            sceneEntryRelRef.current = spec.modulePath;
            setCanvasSyncEntryFile(spec.modulePath);
            void mountCurrentPageScene("mount")
              .then(() => requestAnimationFrame(() => ed.zoomToFit({ animation: { duration: 0 } })))
              .catch((e) => {
                console.error("[solidraw] page scene mount failed", e);
                setSceneError(e instanceof Error ? e.message : String(e));
              });
          }
          if (options.pages) {
            wirePageFilesystemSync(ed, {
              resyncFromServer: refreshPagesFromServer,
              orderLocked: () => orderLockedRef.current,
              onUserCreatePage: async (name, insertIndex) => {
                const json = await apiPost<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>(apiBase, "createPage", {
                  name,
                  insertIndex,
                });
                return json.ok && json.page ? { ok: true, page: json.page } : { ok: false, error: json.error };
              },
              onUserRenamePage: async (modulePath, name) => {
                const json = await apiPost<{ ok: boolean; page?: SolidrawPageSpec; error?: string }>(apiBase, "renamePage", {
                  modulePath,
                  name,
                });
                return json.ok && json.page ? { ok: true, page: json.page } : { ok: false, error: json.error };
              },
              onUserDeletePage: async (modulePath) => {
                const json = await apiPost<{ ok: boolean; error?: string }>(apiBase, "deletePage", { modulePath });
                return json.ok ? { ok: true } : { ok: false, error: json.error };
              },
              onUserReorderPages: async (slugs) => {
                const json = await apiPost<{ ok: boolean; locked?: boolean; error?: string }>(apiBase, "reorderPages", {
                  slugs,
                });
                return json.ok ? { ok: true } : { ok: false, locked: json.locked, error: json.error };
              },
            });
          }
          ed.registerExternalAssetHandler("file", async ({ file, assetId: providedId }) => {
            const buf = await file.arrayBuffer();
            const bytes = new Uint8Array(buf);
            let bin = "";
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
            const res = await fetch("/__solidraw/api/saveAsset", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ fileName: file.name, data: btoa(bin) }),
            });
            const json = (await res.json()) as { ok?: boolean; src?: string };
            if (!json.ok || !json.src) throw new Error("saveAsset failed");
            const assetId = providedId ?? AssetRecordType.createId(getHashForBuffer(buf));
            const asset = await getAssetInfo(ed, file, assetId);
            if (!asset) throw new Error(`saveAsset failed: no asset type for ${file.type || file.name}`);
            asset.props.src = json.src;
            return AssetRecordType.create(asset);
          });
          installMermaidClipboard(ed);
          ed.focus();
          setEd(ed);
        }}
      >
        <MermaidConvertToolbar />
        <AutoLayoutToolbar />
      </Tldraw>
      {sceneError
        ? (
          <div role="alert" data-testid="scene-error" style={errorStyle}>
            {sceneError === refusalRef.current ? sceneError : <>Source has error — showing the last good canvas.{"\n"}{sceneError}</>}
          </div>
        )
        : null}
    </div>
  );
}
