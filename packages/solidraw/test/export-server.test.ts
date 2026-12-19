import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startExportServer, type ExportServerHandle, type ExportServerOptions } from "../src/export-server.ts";
import { projectServerBase, viteCacheDir } from "../src/server.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE = path.join(REPO, "examples/basic");
const CACHE_ROOT = path.join(tmpdir(), "solidraw-vite");
const TIMEOUT = 30_000;

const BADGE_PAGE = `import Badge from "../components/Badge.tsx";
export const name = "Welcome Board";
export default function WelcomePage() {
  return (
    <frame name="Welcome" w={520} h={360}>
      <Badge />
      <text x={40} y={60} >Welcome page</text>
    </frame>
  );
}
`;

const ACCEPT_PAGE = `import Badge from "../components/Badge.tsx";
import.meta.hot.accept("../components/Badge.tsx", () => {});
export default function AcceptPage() {
  return (
    <frame name="Accept" w={520} h={360}>
      <Badge />
    </frame>
  );
}
`;

/** The harness' createExportProject: copy examples/basic, link node_modules. */
function createProject(files: Record<string, string> = {}): string {
  // Canonical path: the server realpaths its root, and cache ids hash that path.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "solidraw-export-server-")));
  cpSync(EXAMPLE, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules"),
  });
  symlinkSync(path.join(EXAMPLE, "node_modules"), path.join(dir, "node_modules"), "dir");
  for (const [rel, source] of Object.entries(files)) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return dir;
}

function removeProject(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

async function withServer<T>(
  project: string,
  options: ExportServerOptions,
  run: (server: ExportServerHandle) => T | Promise<T>,
): Promise<T> {
  const server = await startExportServer(project, options);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  expect(response.status, `${url} answered`).toBe(200);
  return response.text();
}

function edit(file: string, from: string, to: string): void {
  const source = readFileSync(file, "utf8");
  expect(source).toContain(from);
  writeFileSync(file, source.replace(from, to));
}

describe("export server dep cache", () => {
  it(
    "gives export its own variant, outside the project, distinct from open's",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      try {
        const openDir = viteCacheDir(project);
        const exportDir = viteCacheDir(project, "export");
        const daemonDir = viteCacheDir(project, "daemon");
        expect(new Set([openDir, exportDir, daemonDir]).size).toBe(3);

        // open's cache path is unchanged: the bare hash below <tmp>/solidraw-vite.
        const id = createHash("sha1").update(path.resolve(project)).digest("hex").slice(0, 16);
        expect(openDir).toBe(path.join(CACHE_ROOT, id));
        for (const dir of [openDir, exportDir, daemonDir]) {
          expect(path.dirname(dir)).toBe(CACHE_ROOT);
          expect(path.relative(project, dir).startsWith("..")).toBe(true);
        }

        for (const [variant, dir] of [
          ["export", exportDir],
          ["daemon", daemonDir],
        ] as const) {
          const allow = projectServerBase(project, variant).inline.server?.fs?.allow;
          expect(allow).toContain(dir);
        }

        await withServer(project, {}, async (server) => {
          expect(existsSync(exportDir)).toBe(true);
          expect(existsSync(openDir)).toBe(false);
          expect(typeof server.depsHash()).toBe("string");
        });
        // The other variant gets a separate optimizer cache; open's is untouched.
        await withServer(project, { cacheVariant: "daemon" }, async () => {
          expect(existsSync(daemonDir)).toBe(true);
          expect(existsSync(exportDir)).toBe(true);
          expect(existsSync(openDir)).toBe(false);
        });
      } finally {
        removeProject(project);
      }
    },
  );
});

describe("export server refresh", () => {
  it("serves a project reached through a symlinked root", { timeout: TIMEOUT }, async () => {
    const project = createProject({ "pages/welcome.tsx": BADGE_PAGE });
    const link = path.join(realpathSync(tmpdir()), `solidraw-export-link-${path.basename(project)}`);
    symlinkSync(project, link, "dir");
    try {
      await withServer(link, {}, async (server) => {
        expect(await fetchText(`${server.url}/pages/welcome.tsx`)).toContain("components/Badge.tsx");
      });
    } finally {
      unlinkSync(link);
      removeProject(project);
    }
  });

  it(
    "invalidates a changed child immediately and versions the importing page",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "pages/welcome.tsx": BADGE_PAGE });
      try {
        await withServer(project, {}, async (server) => {
          const pageUrl = `${server.url}/pages/welcome.tsx`;
          const first = await fetchText(pageUrl);
          expect(first).toContain("components/Badge.tsx");
          expect(server.pageVersion("pages/welcome.tsx")).toBe(0);
          expect(server.pageVersion("pages/does-not-exist.tsx")).toBe(0);

          // Edit only the child, then refresh in the same tick.
          edit(path.join(project, "components/Badge.tsx"), "x={420}", "x={421}");
          const result = server.refresh();
          expect(result.invalidated).toContain("components/Badge.tsx");
          expect(result.restartRequired).toBe(false);

          const version = server.pageVersion("pages/welcome.tsx");
          expect(version).toBeGreaterThan(0);

          const page = await fetchText(`${pageUrl}?t=${version}`);
          const badgeImport = /["']([^"']*components\/Badge\.tsx[^"']*)["']/.exec(page)?.[1];
          expect(badgeImport, "the page still imports Badge").toBeDefined();
          expect(badgeImport).toContain("?t=");
          const badge = await fetchText(new URL(badgeImport!, server.url).href);
          expect(badge).toContain("421");

          // Nothing changed since: no invalidations and a stable version.
          const stable = server.pageVersion("pages/welcome.tsx");
          const again = server.refresh();
          expect(again.invalidated).toEqual([]);
          expect(again.restartRequired).toBe(false);
          expect(server.pageVersion("pages/welcome.tsx")).toBe(stable);
          expect(server.depsHash()).toMatch(/^[0-9a-f]+$/);
        });
      } finally {
        removeProject(project);
      }
    },
  );

  it(
    "bumps the page version even when the page accepts the child as an HMR dependency",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "pages/accept.tsx": ACCEPT_PAGE });
      try {
        await withServer(project, {}, async (server) => {
          const page = await fetchText(`${server.url}/pages/accept.tsx`);
          // The accept call is what creates the acceptedHmrDeps edge that
          // Vite's own invalidation propagation honours.
          expect(page).toContain('import.meta.hot.accept("/components/Badge.tsx"');

          edit(path.join(project, "components/Badge.tsx"), "x={420}", "x={422}");
          expect(server.refresh().invalidated).toContain("components/Badge.tsx");
          expect(server.pageVersion("pages/accept.tsx")).toBeGreaterThan(0);
        });
      } finally {
        removeProject(project);
      }
    },
  );

  it(
    "reports a deleted tracked file and requires a restart",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "components/Extra.tsx": `export default function Extra() { return <text >extra</text>; }\n` });
      try {
        await withServer(project, {}, async (server) => {
          expect(await fetchText(`${server.url}/components/Extra.tsx`)).toContain("extra");
          expect(server.refresh()).toEqual({ invalidated: [], restartRequired: false });

          unlinkSync(path.join(project, "components/Extra.tsx"));
          const result = server.refresh();
          expect(result.invalidated).toContain("components/Extra.tsx");
          expect(result.restartRequired).toBe(true);
        });
      } finally {
        removeProject(project);
      }
    },
  );

  it(
    "requires a restart when a new file appears next to a tracked one",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "pages/welcome.tsx": BADGE_PAGE });
      try {
        await withServer(project, {}, async (server) => {
          await fetchText(`${server.url}/pages/welcome.tsx`);
          writeFileSync(
            path.join(project, "pages/created.tsx"),
            `export default function Created() { return <text >created</text>; }\n`,
          );
          const result = server.refresh();
          expect(result.invalidated).toEqual([]);
          expect(result.restartRequired).toBe(true);
        });
      } finally {
        removeProject(project);
      }
    },
  );

  it(
    "requires a restart when package.json changes",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      try {
        await withServer(project, {}, async (server) => {
          expect(server.refresh()).toEqual({ invalidated: [], restartRequired: false });
          writeFileSync(path.join(project, "package.json"), readFileSync(path.join(project, "package.json"), "utf8") + "\n");
          expect(server.refresh().restartRequired).toBe(true);
        });
      } finally {
        removeProject(project);
      }
    },
  );
});

describe("export server logging", () => {
  it(
    "routes Vite errors to the log callback and keeps stdout result-only",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "components/Broken.tsx": "export default function Broken( {\n" });
      const logs: string[] = [];
      try {
        await withServer(project, { logLevel: "error", log: (message) => logs.push(message) }, async (server) => {
          const written: string[] = [];
          const stdoutWrite = process.stdout.write.bind(process.stdout);
          process.stdout.write = ((chunk: string | Uint8Array) => {
            written.push(String(chunk));
            return true;
          }) as typeof process.stdout.write;
          try {
            await fetch(`${server.url}/components/Broken.tsx`).then((response) => response.text());
          } finally {
            process.stdout.write = stdoutWrite;
          }
          expect(logs.join("\n")).toContain("Broken.tsx");
          // Solid 2's native compiler (replacing Babel / vite-plugin-solid) reports
          // the missing brace rather than Babel's "Unexpected token".
          expect(logs.join("\n")).toContain("Expected `}` but found `EOF`");
          expect(written).toEqual([]);
        });
      } finally {
        removeProject(project);
      }
    },
  );
});
