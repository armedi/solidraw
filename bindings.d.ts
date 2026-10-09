/** Shared binding contract between Deno main and the SoliDraw shell webview. */
export interface SolidrawSource {
  file: string;
  line: number;
  column: number;
  id: string;
}

export interface PatchJsxPropRequest {
  file: string;
  line: number;
  column: number;
  prop: string;
  value: string | number | boolean;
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

export interface Bindings {
  getProjectRoot(): Promise<string>;
  openFolder(path?: string): Promise<string>;
  listProjectFiles(): Promise<FileEntry[]>;
  readProjectFile(path: string): Promise<string>;
  writeProjectFile(path: string, content: string): Promise<void>;
  getPreviewUrl(): Promise<string>;
  patchJsxProp(req: PatchJsxPropRequest): Promise<PatchJsxPropResult>;
  reorderJsxSibling(req: {
    file: string;
    line: number;
    column: number;
    direction: "up" | "down";
  }): Promise<StructureEditResult>;
  reorderJsxChildren(req: {
    file: string;
    parentLine: number;
    parentColumn: number;
    orderedKeys: string[];
  }): Promise<StructureEditResult>;
  insertJsxChild(req: {
    file: string;
    parentLine: number;
    parentColumn: number;
    tag: string;
    props: Record<string, string | number | boolean>;
  }): Promise<StructureEditResult>;
  deleteJsxElement(req: {
    file: string;
    line: number;
    column: number;
  }): Promise<StructureEditResult>;
  moveJsxToParent(req: {
    file: string;
    line: number;
    column: number;
    parentLine: number;
    parentColumn: number;
  }): Promise<StructureEditResult>;
  inspectJsxElementLayout(req: Pick<SolidrawSource, "file" | "line" | "column">): Promise<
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
  inspectJsxElement(req: Pick<SolidrawSource, "file" | "line" | "column">): Promise<{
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
