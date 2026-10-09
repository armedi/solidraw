import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";
import type { FileEntry, ProjectUiState, SolidrawSource } from "../../../bindings.d.ts";
import { getBindings } from "./bindings-shim.ts";
import {
  applyParseMarkers,
  mayApplyServerTextToMonaco,
  type SaveUiState,
  validateEditorBuffer,
} from "./editor-save.ts";

const bindings = getBindings();

self.MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === "typescript" || label === "javascript") return new tsWorker();
    return new editorWorker();
  },
};

type ViewMode = ProjectUiState["viewMode"];

const state: {
  viewMode: ViewMode;
  splitRatio: number;
  agentCollapsed: boolean;
  projectRoot: string;
  openFiles: string[];
  activeFile: string | null;
  models: Map<string, monaco.editor.ITextModel>;
} = {
  viewMode: "split",
  splitRatio: 0.55,
  agentCollapsed: false,
  projectRoot: "",
  openFiles: [],
  activeFile: null,
  models: new Map(),
};

let editor: monaco.editor.IStandaloneCodeEditor;
let previewUrl = "";
let suppressModelSync = false;
let saveDebounce: ReturnType<typeof setTimeout> | null = null;
const SAVE_DEBOUNCE_MS = 450;
let userModelChangeCount = 0;
const shellFileOps = new Map<string, Promise<void>>();
let saveUiState: SaveUiState = "saved";
let saveStatusEl: HTMLSpanElement | null = null;

function cancelPendingSave() {
  if (saveDebounce) {
    clearTimeout(saveDebounce);
    saveDebounce = null;
  }
}

function enqueueShellFileOp(rel: string, op: () => Promise<void>): Promise<void> {
  const prev = shellFileOps.get(rel) ?? Promise.resolve();
  const next = prev.then(op, op);
  shellFileOps.set(
    rel,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

const els = {
  app: document.getElementById("app")!,
  lockedToast: null as HTMLDivElement | null,
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function updateSaveStatus(state: SaveUiState) {
  saveUiState = state;
  if (!saveStatusEl) return;
  saveStatusEl.className = `save-status ${state}`;
  if (state === "saved") saveStatusEl.textContent = "Saved";
  else if (state === "pending") saveStatusEl.textContent = "Saving…";
  else saveStatusEl.textContent = "Not saved — syntax error";
}

function showLocked(msg: string) {
  if (!els.lockedToast) {
    els.lockedToast = el("div", "locked-toast");
    document.body.appendChild(els.lockedToast);
  }
  els.lockedToast.textContent = msg;
  els.lockedToast.classList.add("show");
  setTimeout(() => els.lockedToast?.classList.remove("show"), 2500);
}

function renderShell() {
  els.app.innerHTML = "";
  const root = el("div", `app-root${state.agentCollapsed ? " agent-collapsed" : ""}`);

  const agent = el("div", "agent-pane");
  const agentHeader = el("header");
  agentHeader.append(el("span", undefined, "Agent"), (() => {
    const b = el("button", undefined, state.agentCollapsed ? "»" : "«");
    b.onclick = () => {
      state.agentCollapsed = !state.agentCollapsed;
      persistUi();
      renderShell();
    };
    return b;
  })());
  agent.append(agentHeader);
  if (!state.agentCollapsed) {
    agent.append(
      el(
        "div",
        "placeholder",
        "AI agent chat will live here. This PoC keeps the column reserved and collapsible.",
      ),
    );
  }

  const workspace = el("div", "workspace");
  const toolbar = el("div", "toolbar");
  const mkMode = (mode: ViewMode, label: string, shortcut: string) => {
    const btn = el("button", state.viewMode === mode ? "active" : "", `${label} (${shortcut})`);
    btn.onclick = () => setViewMode(mode);
    return btn;
  };
  toolbar.append(
    el("span", "title", "SoliDraw"),
    mkMode("code", "Code", "⌘1"),
    mkMode("split", "Split", "⌘2"),
    mkMode("preview", "Preview", "⌘3"),
    (() => {
      const s = el("span", "spacer");
      return s;
    })(),
    (() => {
      const b = el("button", undefined, "Open folder…");
      b.onclick = async () => {
        const path = prompt("Path to Solid project folder:", state.projectRoot);
        if (!path) return;
        state.projectRoot = await bindings.openFolder(path);
        await refreshTree();
        renderShell();
      };
      return b;
    })(),
    el("span", "project-path", state.projectRoot),
    (() => {
      const s = el("span", `save-status ${saveUiState}`);
      saveStatusEl = s;
      updateSaveStatus(saveUiState);
      return s;
    })(),
  );

  const mainSplit = el("div", "main-split");
  mainSplit.style.setProperty("--code-width", `${state.splitRatio * 100}%`);

  const codePane = el("div", `pane code-pane${state.viewMode === "preview" ? " hidden" : ""}`);
  const codeLayout = el("div", "code-layout");
  const treeHost = el("div", "file-tree");
  const editorHost = el("div", "editor-host");
  codeLayout.append(treeHost, editorHost);
  codePane.append(codeLayout);

  const splitter = el("div", "splitter");
  if (state.viewMode !== "split") splitter.style.display = "none";

  const previewPane = el("div", `pane preview-pane${state.viewMode === "code" ? " hidden" : ""}`);
  const iframe = el("iframe", "preview-frame") as HTMLIFrameElement;
  iframe.src = previewUrl;
  previewPane.append(iframe);

  mainSplit.append(codePane, splitter, previewPane);

  const logDrawer = el("div", "log-drawer");
  workspace.append(toolbar, mainSplit, logDrawer);
  root.append(agent, workspace);
  els.app.append(root);

  wireSplitter(splitter, mainSplit);
  mountEditor(editorHost);
  renderTree(treeHost);
  pollLogs(logDrawer);

}

if (!(window as unknown as { __solidrawMsg?: boolean }).__solidrawMsg) {
  (window as unknown as { __solidrawMsg?: boolean }).__solidrawMsg = true;
  window.addEventListener("message", onPreviewMessage);
}

function setViewMode(mode: ViewMode) {
  state.viewMode = mode;
  persistUi();
  renderShell();
}

function wireSplitter(splitter: HTMLElement, host: HTMLElement) {
  let dragging = false;
  splitter.onmousedown = (e) => {
    dragging = true;
    e.preventDefault();
  };
  window.onmousemove = (e) => {
    if (!dragging) return;
    const rect = host.getBoundingClientRect();
    const ratio = Math.min(0.85, Math.max(0.15, (e.clientX - rect.left) / rect.width));
    state.splitRatio = ratio;
    host.style.setProperty("--code-width", `${ratio * 100}%`);
  };
  window.onmouseup = () => {
    if (dragging) persistUi();
    dragging = false;
  };
}

function mountEditor(host: HTMLElement) {
  if (editor) {
    host.appendChild(editor.getDomNode()!);
    editor.layout();
    return;
  }
  editor = monaco.editor.create(host, {
    theme: "vs-dark",
    automaticLayout: true,
    fontSize: 13,
    minimap: { enabled: false },
    tabSize: 2,
  });

  editor.onDidChangeModelContent(() => {
    if (suppressModelSync || !state.activeFile) return;
    userModelChangeCount++;
    const rel = state.activeFile;
    const model = editor.getModel();
    if (model) applyParseMarkers(model, rel);
    const valid = validateEditorBuffer(model?.getValue() ?? "", rel);
    if (!valid.ok) {
      updateSaveStatus("syntax-error");
      return;
    }
    updateSaveStatus("pending");
    if (saveDebounce) clearTimeout(saveDebounce);
    saveDebounce = setTimeout(() => {
      saveDebounce = null;
      void enqueueShellFileOp(rel, () => flushSave(rel)).catch((e) => {
        console.warn("[solidraw] save failed", e);
      });
    }, SAVE_DEBOUNCE_MS);
  });
}

function notifyPreviewDiskSource(rel: string, content: string) {
  const iframe = document.querySelector("iframe.preview-frame") as HTMLIFrameElement | null;
  iframe?.contentWindow?.postMessage({ type: "solidraw:disk-source", file: rel, content }, "*");
}

async function flushSave(rel: string) {
  const text = editor.getValue();
  const valid = validateEditorBuffer(text, rel);
  if (!valid.ok) {
    updateSaveStatus("syntax-error");
    const model = editor.getModel();
    if (model) applyParseMarkers(model, rel);
    return;
  }
  const result = await bindings.writeProjectFile(rel, text);
  if (result.refused) {
    updateSaveStatus("syntax-error");
    const model = editor.getModel();
    if (model) applyParseMarkers(model, rel);
    return;
  }
  updateSaveStatus("saved");
  const diskText = result.normalizedContent ?? text;
  notifyPreviewDiskSource(rel, diskText);
  if (result.normalizedContent) {
    applyFullFileToMonaco(rel, result.normalizedContent);
  }
}

/** Monaco edit that flows through the same path as typing (for e2e). */
function moveCursorAfterInEditor(anchor: string) {
  const model = editor.getModel();
  if (!model) throw new Error("no model");
  const text = model.getValue();
  const idx = text.indexOf(anchor);
  if (idx < 0) throw new Error(`anchor not found: ${anchor}`);
  const pos = model.getPositionAt(idx + anchor.length);
  editor.setPosition(pos);
  editor.revealPositionInCenter(pos);
  editor.focus();
}

function replaceInActiveEditor(search: string, replace: string) {
  const model = editor.getModel();
  if (!model || !state.activeFile) throw new Error("no active editor model");
  const text = model.getValue();
  const idx = text.indexOf(search);
  if (idx < 0) throw new Error(`search string not found: ${search}`);
  const start = model.getPositionAt(idx);
  const end = model.getPositionAt(idx + search.length);
  editor.executeEdits("solidraw-e2e", [{
    range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
    text: replace,
  }]);
}

function mutateJsxPropInEditor(prop: string, value: number | string) {
  const model = editor.getModel();
  if (!model || !state.activeFile) throw new Error("no active editor model");
  const text = model.getValue();
  const re = new RegExp(`${prop}=\\{[^}]+\\}`);
  const lit = typeof value === "number" ? `${prop}={${value}}` : `${prop}={"${value}"}`;
  const next = text.replace(re, lit);
  if (next === text) throw new Error(`prop ${prop} not found for mutate`);
  const idx = text.search(re);
  const start = model.getPositionAt(idx);
  const end = model.getPositionAt(idx + text.match(re)![0].length);
  editor.executeEdits("solidraw-e2e", [{
    range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column),
    text: lit,
  }]);
}

if (import.meta.env.DEV) {
  const win = window as unknown as {
    __solidrawShellReplaceInEditor?: (search: string, replace: string) => void;
    __solidrawShellMoveCursorAfter?: (anchor: string) => void;
    __solidrawShellMutateJsxProp?: (prop: string, value: number | string) => void;
    __solidrawShellSaveNow?: () => Promise<void>;
    __solidrawShellMetrics?: () => { userModelChangeCount: number };
    __solidrawShellEditorText?: () => string;
  };
  win.__solidrawShellReplaceInEditor = replaceInActiveEditor;
  win.__solidrawShellMoveCursorAfter = moveCursorAfterInEditor;
  win.__solidrawShellMutateJsxProp = mutateJsxPropInEditor;
  win.__solidrawShellSaveNow = async () => {
    if (!state.activeFile) return;
    cancelPendingSave();
    const rel = state.activeFile;
    await enqueueShellFileOp(rel, () => flushSave(rel));
  };
  win.__solidrawShellResetMetrics = () => {
    userModelChangeCount = 0;
  };
  win.__solidrawShellMetrics = () => ({ userModelChangeCount });
  win.__solidrawShellEditorText = () => editor.getModel()?.getValue() ?? "";
}

async function openFile(relPath: string) {
  if (!state.openFiles.includes(relPath)) state.openFiles.push(relPath);
  state.activeFile = relPath;
  let model = state.models.get(relPath);
  if (!model) {
    const content = await bindings.readProjectFile(relPath);
    const uri = monaco.Uri.parse(`file:///${relPath}`);
    model = monaco.editor.createModel(content, "typescript", uri);
    state.models.set(relPath, model);
  }
  editor.setModel(model);
  applyParseMarkers(model, relPath);
  updateSaveStatus("saved");
}

function applyFullFileToMonaco(rel: string, content: string) {
  const model = state.models.get(rel);
  if (!model || model.getValue() === content) return;
  if (!mayApplyServerTextToMonaco(rel, state.activeFile, model.getValue())) return;
  cancelPendingSave();
  suppressModelSync = true;
  model.setValue(content);
  suppressModelSync = false;
  applyParseMarkers(model, rel);
  updateSaveStatus("saved");
}

function applyCanvasPatches(source: SolidrawSource, props: Record<string, string | number | boolean>) {
  const rel = normalizeFile(source.file);
  const patchProps = { ...props };
  void enqueueShellFileOp(rel, async () => {
    cancelPendingSave();
    const result = await bindings.patchJsxProps({
      file: rel,
      line: source.line,
      column: source.column,
      stableId: source.stableId,
      props: patchProps,
    });
    if (!result.ok) {
      if (result.locked) showLocked(result.error ?? "Property locked in source");
      else if (result.error) showLocked(result.error);
      return;
    }
    if (result.newContent) {
      notifyPreviewDiskSource(rel, result.newContent);
      applyFullFileToMonaco(rel, result.newContent);
    }
  });
}

function normalizeFile(file: string): string {
  const root = state.projectRoot.replace(/\\/g, "/");
  const f = file.replace(/\\/g, "/");
  if (f.startsWith(root)) return f.slice(root.length + 1);
  return f.replace(/^\//, "");
}

function onPreviewMessage(ev: MessageEvent) {
  const data = ev.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "solidraw:patch") {
    applyCanvasPatches(data.source as SolidrawSource, data.props as Record<string, string | number | boolean>);
  }
  if (data.type === "solidraw:select") {
    void revealInEditor(data.source as SolidrawSource);
  }
  if (data.type === "solidraw:inspect-request") {
    void handleInspectRequest(data as { id: number; source: SolidrawSource });
  }
  if (data.type === "solidraw:structure-request") {
    void handleStructureRequest(data as { id: number; method: string; args: Record<string, unknown> });
  }
}

async function handleStructureRequest(msg: {
  id: number;
  method: string;
  args: Record<string, unknown>;
}) {
  const bindingsApi = bindings as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const fn = bindingsApi[msg.method];
  const iframe = document.querySelector("iframe.preview-frame") as HTMLIFrameElement | null;
  if (!fn) {
    iframe?.contentWindow?.postMessage(
      { type: "solidraw:structure-response", id: msg.id, result: { ok: false, error: "Unknown method" } },
      "*",
    );
    return;
  }
  try {
    const relForOp = typeof msg.args.file === "string" ? normalizeFile(msg.args.file as string) : null;
    const result = relForOp
      ? await enqueueShellFileOp(relForOp, async () =>
        (await fn(msg.args)) as { ok: boolean; newContent?: string; locked?: boolean; error?: string })
      : (await fn(msg.args)) as { ok: boolean; newContent?: string; locked?: boolean; error?: string };
    if (result.ok && result.newContent && relForOp) {
      cancelPendingSave();
      await openFile(relForOp);
      notifyPreviewDiskSource(relForOp, result.newContent);
      applyFullFileToMonaco(relForOp, result.newContent);
    }
    if (!result.ok && result.locked) {
      showLocked(result.error ?? "Structure edit locked in source");
    }
    iframe?.contentWindow?.postMessage(
      { type: "solidraw:structure-response", id: msg.id, result },
      "*",
    );
  } catch (e) {
    iframe?.contentWindow?.postMessage(
      {
        type: "solidraw:structure-response",
        id: msg.id,
        result: { ok: false, error: e instanceof Error ? e.message : String(e) },
      },
      "*",
    );
  }
}

async function handleInspectRequest(msg: { id: number; source: SolidrawSource }) {
  const rel = normalizeFile(msg.source.file);
  const result = await bindings.inspectJsxElement({
    file: rel,
    line: msg.source.line,
    column: msg.source.column,
  });
  const iframe = document.querySelector("iframe.preview-frame") as HTMLIFrameElement | null;
  iframe?.contentWindow?.postMessage(
    { type: "solidraw:inspect-response", id: msg.id, result },
    "*",
  );
}

async function revealInEditor(source: SolidrawSource) {
  const rel = normalizeFile(source.file);
  await openFile(rel);
  const model = state.models.get(rel);
  if (!model) return;
  const pos = { lineNumber: source.line, column: source.column + 1 };
  editor.setSelection(new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column + 8));
  editor.revealLineInCenter(pos.lineNumber);
}

// Exposed for Deno binding `revealSource`
// deno-lint-ignore no-explicit-any
(globalThis as any).__solidrawReveal = (source: SolidrawSource) => {
  void revealInEditor(source);
};

function renderTree(host: HTMLElement) {
  host.innerHTML = "";
  void bindings.listProjectFiles().then((tree) => {
    const walk = (entries: FileEntry[], depth = 0) => {
      for (const entry of entries) {
        if (entry.kind === "directory") {
          host.append(el("div", "dir", `${"  ".repeat(depth)}${entry.name}/`));
          if (entry.children) walk(entry.children, depth + 1);
        } else if (/\.(tsx|ts|jsx|js|json|css|html)$/.test(entry.name)) {
          const btn = el("button", state.activeFile === entry.path ? "active" : "", `${"  ".repeat(depth)}${entry.name}`);
          btn.onclick = () => {
            void openFile(entry.path);
            renderTree(host);
          };
          host.append(btn);
        }
      }
    };
    walk(tree);
  });
}

async function refreshTree() {
  state.models.clear();
  state.openFiles = [];
  state.activeFile = null;
}

async function pollLogs(host: HTMLElement) {
  const tick = async () => {
    try {
      const lines = await bindings.getDevServerLog();
      host.textContent = lines.slice(-80).join("\n");
    } catch {
      /* ignore */
    }
    setTimeout(tick, 1500);
  };
  void tick();
}

async function persistUi() {
  await bindings.saveUiState({
    viewMode: state.viewMode,
    splitRatio: state.splitRatio,
    agentCollapsed: state.agentCollapsed,
  });
}

async function bootstrap() {
  state.projectRoot = await bindings.getProjectRoot();
  const ui = await bindings.getUiState();
  state.viewMode = ui.viewMode;
  state.splitRatio = ui.splitRatio;
  state.agentCollapsed = ui.agentCollapsed;
  previewUrl = await bindings.getPreviewUrl();
  renderShell();
  const files = await bindings.listProjectFiles();
  const firstTsx = findFirstTsx(files);
  if (firstTsx) await openFile(firstTsx);
}

function findFirstTsx(entries: FileEntry[]): string | null {
  for (const e of entries) {
    if (e.kind === "file" && e.name.endsWith(".tsx")) return e.path;
    if (e.children) {
      const nested = findFirstTsx(e.children);
      if (nested) return nested;
    }
  }
  return null;
}

window.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey) {
    if (e.key === "1") setViewMode("code");
    if (e.key === "2") setViewMode("split");
    if (e.key === "3") setViewMode("preview");
    if (e.key === "s" || e.key === "S") {
      e.preventDefault();
      if (state.activeFile) {
        cancelPendingSave();
        const rel = state.activeFile;
        void enqueueShellFileOp(rel, () => flushSave(rel));
      }
    }
    return;
  }
});

void bootstrap();
