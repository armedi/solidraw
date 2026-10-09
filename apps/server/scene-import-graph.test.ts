import {
  fileIsDependencyOfSceneEntry,
  isUnderProjectRoot,
  moduleReachableFromSceneEntry,
} from "./scene-import-graph.ts";

Deno.test("isUnderProjectRoot matches files under opened folder only", () => {
  const root = "/tmp/my-solid-project";
  if (!isUnderProjectRoot("/tmp/my-solid-project/src/App.tsx", root)) {
    throw new Error("expected under root");
  }
  if (isUnderProjectRoot("/tmp/other/App.tsx", root)) {
    throw new Error("expected outside root");
  }
});

Deno.test("moduleReachableFromSceneEntry walks importers to scene entry", () => {
  const sceneEntry = "/proj/src/App.tsx";
  const child = { id: "child", file: "/proj/src/Child.tsx", importers: [] as unknown[] };
  const app = { id: "app", file: sceneEntry, importers: [] as unknown[] };
  (child as { importers: unknown[] }).importers = [app];

  if (!moduleReachableFromSceneEntry(sceneEntry, child as never)) {
    throw new Error("child should reach App");
  }
});

Deno.test("fileIsDependencyOfSceneEntry walks imports from scene entry", () => {
  const sceneEntry = "/proj/src/App.tsx";
  const child = { file: "/proj/src/Child.tsx", importedModules: new Set(), importers: new Set() };
  const app = { file: sceneEntry, importedModules: new Set([child]), importers: new Set() };
  const server = {
    moduleGraph: {
      getModulesByFile: (f: string) => (f === sceneEntry ? new Set([app]) : undefined),
    },
  };
  if (!fileIsDependencyOfSceneEntry(server as never, sceneEntry, "/proj/src/Child.tsx")) {
    throw new Error("Child should be reachable via importedModules from App");
  }
});
