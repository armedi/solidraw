/** Shared binding contract between Deno main and the SoliDraw shell webview. */
export interface SolidrawSource {
  file: string;
  line: number;
  column: number;
  /** Stable `data-solidraw-id` — identity across source edits. */
  stableId: string;
  /** @deprecated Legacy alias; equals `stableId` when set. */
  id?: string;
}

export interface PatchJsxPropRequest {
  file: string;
  line: number;
  column: number;
  prop: string;
  value: string | number | boolean;
  stableId?: string;
}

export interface PatchJsxPropResult {
  ok: boolean;
  error?: string;
  locked?: boolean;
  newContent?: string;
}

export interface StructureEditResult {
  ok: boolean;
  error?: string;
  locked?: boolean;
  newContent?: string;
  line?: number;
  column?: number;
}

export interface FileEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  children?: FileEntry[];
}

export interface ProjectUiState {
  viewMode: "code" | "split" | "preview";
  splitRatio: number;
  agentCollapsed: boolean;
}

export interface WriteProjectFileResult {
  written: boolean;
  normalizedContent?: string;
  revision?: number;
  refused?: boolean;
  error?: string;
}

export interface DevSyncMetrics {
  projectFileWrites: number;
}

export interface Bindings {
  getProjectRoot(): Promise<string>;
  openFolder(path?: string): Promise<string>;
  listProjectFiles(): Promise<FileEntry[]>;
  readProjectFile(path: string): Promise<string>;
  writeProjectFile(path: string, content: string): Promise<WriteProjectFileResult>;
  getDevSyncMetrics(): Promise<DevSyncMetrics>;
  resetDevSyncMetrics(): Promise<void>;
  getPreviewUrl(): Promise<string>;
  patchJsxProp(req: PatchJsxPropRequest): Promise<PatchJsxPropResult>;
  patchJsxProps(req: PatchJsxPropRequest & {
    props: Record<string, string | number | boolean>;
  }): Promise<PatchJsxPropResult>;
  reorderJsxSibling(req: {
    file: string;
    line: number;
    column: number;
    direction: "up" | "down";
    stableId?: string;
  }): Promise<StructureEditResult>;
  reorderJsxChildren(req: {
    file: string;
    parentLine: number;
    parentColumn: number;
    orderedKeys: string[];
    parentStableId?: string;
  }): Promise<StructureEditResult>;
  insertJsxChild(req: {
    file: string;
    parentLine: number;
    parentColumn: number;
    tag: string;
    props: Record<string, string | number | boolean>;
    parentStableId?: string;
  }): Promise<StructureEditResult>;
  deleteJsxElement(req: {
    file: string;
    line: number;
    column: number;
    stableId?: string;
  }): Promise<StructureEditResult>;
  moveJsxToParent(req: {
    file: string;
    line: number;
    column: number;
    parentLine: number;
    parentColumn: number;
    stableId?: string;
    parentStableId?: string;
  }): Promise<StructureEditResult>;
  inspectJsxElementLayout(req: Pick<SolidrawSource, "file" | "line" | "column" | "stableId">): Promise<
    | {
        ok: true;
        parentLine: number;
        parentColumn: number;
        childrenLocked: boolean;
        ownChildrenLocked: boolean;
        siblings: Array<{ line: number; column: number; key: string; tag: string }>;
      }
    | { ok: false; error: string }
  >;
  inspectJsxElement(req: Pick<SolidrawSource, "file" | "line" | "column" | "stableId">): Promise<{
    ok: boolean;
    tag?: string;
    props?: Array<{ name: string; locked: boolean; value?: string | number | boolean }>;
    error?: string;
  }>;
  getUiState(): Promise<ProjectUiState>;
  saveUiState(state: ProjectUiState): Promise<void>;
  getDevServerLog(): Promise<string[]>;
  revealSource(source: SolidrawSource): Promise<void>;
}

declare global {
  const bindings: Bindings;
}

export {};
