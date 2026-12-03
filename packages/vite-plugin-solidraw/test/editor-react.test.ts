import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import solidraw from "../src/index.ts";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginRequire = createRequire(path.join(PLUGIN_ROOT, "package.json"));
const pluginReactPkg = pluginRequire.resolve("react/package.json");
const pluginReactDir = realpathSync(path.dirname(pluginReactPkg));
const pluginReactVersion = (JSON.parse(readFileSync(pluginReactPkg, "utf8")) as { version: string }).version;
const pluginReactDomDir = realpathSync(path.dirname(pluginRequire.resolve("react-dom/package.json")));

const posix = (p: string) => p.replace(/\\/g, "/");

/** Strip query/hash and resolve symlinks for canonical path comparison. */
function realModulePath(id: string): string {
  return posix(realpathSync(id.replace(/[?#].*$/, "")));
}

describe("editor React single-instance pinning", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("resolves react and react-dom to the plugin's own install even when another React copy sits next to an importer", async () => {
    // Simulate a parent workspace (or npm hoist) that places a competing React
    // major alongside a hoisted tldraw-like package and above `.solidraw/`.
    const workspace = mkdtempSync(path.join(tmpdir(), "solidraw-react-pin-"));
    dirs.push(workspace);

    const project = path.join(workspace, ".solidraw");
    mkdirSync(path.join(project, "pages"), { recursive: true });
    writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify({ name: "solidraw-canvas", private: true, type: "module" }),
    );
    writeFileSync(
      path.join(project, "pages/index.tsx"),
      "export default function Home() { return <text x={0} y={0}>Hi</text>; }\n",
    );

    // Competing React + ReactDOM + hoisted consumer + `react-*` sibling in parent node_modules.
    const nm = path.join(workspace, "node_modules");
    for (const [pkg, files] of Object.entries({
      react: {
        "package.json": JSON.stringify({ name: "react", version: "18.3.1", main: "index.js" }),
        "index.js": "module.exports = { version: '18.3.1-rogue' };\n",
        "jsx-runtime.js": "module.exports = { jsx() {} };\n",
      },
      "react-dom": {
        "package.json": JSON.stringify({ name: "react-dom", version: "18.3.1", main: "index.js" }),
        "index.js": "module.exports = { version: '18.3.1-rogue' };\n",
        "client.js": "module.exports = { createRoot() {} };\n",
      },
      "react-intl": {
        "package.json": JSON.stringify({ name: "react-intl", version: "12.0.0", main: "index.js" }),
        "index.js": "export const sentinel = 'react-intl';\n",
      },
      "hoisted-tldraw": {
        "package.json": JSON.stringify({ name: "hoisted-tldraw", version: "5.6.2", type: "module", main: "index.mjs" }),
        "index.mjs": "import React from 'react'; export const reactVersion = React.version;\n",
      },
    })) {
      const dir = path.join(nm, pkg);
      mkdirSync(dir, { recursive: true });
      for (const [file, content] of Object.entries(files)) {
        writeFileSync(path.join(dir, file), content);
      }
    }

    const hoistedImporter = path.join(nm, "hoisted-tldraw/index.mjs");
    const clientImporter = path.join(PLUGIN_ROOT, "dist/client.js");
    const cacheDir = path.join(workspace, ".vite-cache");

    const server = await createServer({
      configFile: false,
      root: project,
      cacheDir,
      logLevel: "silent",
      plugins: [solidraw()],
      optimizeDeps: { noDiscovery: true, include: ["hoisted-tldraw"] },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });

    try {
      const optimizer = server.environments.client.depsOptimizer!;
      await optimizer.init();
      await optimizer.scanProcessing;

      const resolve = async (id: string, importer: string) => {
        const res = await server.environments.client.pluginContainer.resolveId(id, importer, { scan: true });
        expect(res, `${id} from ${importer} should resolve`).toBeTruthy();
        return realModulePath(res!.id);
      };

      const expectedReact = posix(pluginReactDir) + "/";
      const expectedReactDom = posix(pluginReactDomDir) + "/";

      for (const id of ["react", "react/jsx-runtime"]) {
        const fromHoisted = await resolve(id, hoistedImporter);
        const fromClient = await resolve(id, clientImporter);
        expect(fromHoisted.startsWith(expectedReact), `${id} from hoisted resolved to ${fromHoisted}`).toBe(true);
        expect(fromHoisted).toBe(fromClient);
      }

      for (const id of ["react-dom", "react-dom/client"]) {
        const fromHoisted = await resolve(id, hoistedImporter);
        const fromClient = await resolve(id, clientImporter);
        expect(fromHoisted.startsWith(expectedReactDom), `${id} from hoisted resolved to ${fromHoisted}`).toBe(true);
        expect(fromHoisted).toBe(fromClient);
      }

      // Packages that merely share a `react-` prefix must not be captured by the `react` alias.
      const reactIntl = await resolve("react-intl", hoistedImporter);
      expect(reactIntl).toBe(posix(realpathSync(path.join(nm, "react-intl/index.js"))));

      // Rolldown's dep pre-bundler must also resolve `hoisted-tldraw`'s `react`
      // import to the plugin's React rather than the rogue copy next to it.
      const hoistedDep = optimizer.metadata.optimized["hoisted-tldraw"] ?? optimizer.metadata.discovered["hoisted-tldraw"];
      expect(hoistedDep, "hoisted-tldraw was queued for dep optimization").toBeTruthy();
      await hoistedDep!.processing;
      const bundled = readFileSync(hoistedDep!.file, "utf8");
      expect(bundled).not.toContain("18.3.1-rogue");
      expect(bundled).toContain(pluginReactVersion);
    } finally {
      await server.close();
    }
  });
});
