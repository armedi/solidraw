import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { probePng, probeSvg, reserveFreePort, type Rgba } from "./export-cli-harness.ts";
import { removeViteCacheDir } from "./tmp-cache.ts";
import {
  dragOnCanvas,
  expectEditorSyncIdle,
  expectNoUnmanagedShapes,
  metrics,
  openPageMenu,
  selectPageFromMenu,
  shapes,
} from "./helpers.ts";

// The shared Playwright dev server owns this port (playwright.config.ts). The
// consumer CLI must never claim it: freePort() would SIGTERM the shared server
// and every later spec would fail to connect.
const SHARED_PORT = Number(process.env.SOLIDRAW_E2E_PORT ?? 5173);
// A distinct port for the consumer CLI, picked so it cannot equal the shared one.
const PORT = SHARED_PORT === 5199 ? 5198 : 5199;
const REPO = process.cwd();

/**
 * Stable, gitignored cache shared by every run of this worktree: the packed
 * tarballs and the install the CLI runs from.
 *
 * Both paths are fixed rather than per-run, because pnpm keys its virtual
 * store on the dependency's spec. The CLI host depends on the tarball by path
 * (`file:<tgz>`), so a per-run path (the old spec used `process.pid`) would add
 * one ~150 MB `node_modules/.pnpm/solidraw@file+…` entry per run and never
 * reclaim it. At a fixed path a rebuilt tarball is a content change that pnpm
 * detects and swaps in place, so repeated runs reuse the install and the
 * content-addressable store hardlinks the dependency tree instead of copying
 * it. Measured: a warm re-run adds ~70 bytes of store metadata and no
 * `node_modules/.pnpm` entries.
 */
const CACHE = path.join(REPO, ".solidraw-e2e");
const PACK_DIR = path.join(CACHE, "pack");
const CLI_HOST = path.join(CACHE, "cli-host");
/** Hashes of the tarballs the host's lockfile was resolved against. */
const PACK_HASHES = path.join(CACHE, "pack-hashes.json");

// Pin the package manager to the repository's, so pnpm cannot resolve a
// different major between runs: separate majors use separate stores (v10,
// v11) and would grow one of them instead of reusing the other.
const ROOT_MANIFEST = JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8")) as {
  packageManager?: string;
};
const PACKAGE_MANAGER = ROOT_MANIFEST.packageManager ?? "pnpm@10.33.4";

let project = "";
let tgz = "";
let child: ChildProcess | null = null;
let log = "";

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function freePort(port: number) {
  try {
    const pids = execFileSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim();
    if (!pids) return;
    for (const pid of pids.split(/\s+/)) {
      try {
        process.kill(Number(pid), "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* port free */
  }
}

function pnpm(cwd: string, args: string[]): void {
  execFileSync("pnpm", args, { cwd, env: process.env, stdio: "inherit", timeout: 240_000 });
}

/**
 * Run the packed CLI the way a consumer does: from the project directory, with
 * `.` as the target, and with the packed install's `node_modules/.bin` first
 * on PATH. `vpx <bin>` execs the first `node_modules/.bin/<bin>` it finds from
 * the cwd or on PATH, so this runs the installed tarball while keeping the
 * process cwd inside the Vite-free project — a `process.cwd()`-relative
 * resolution bug in the CLI cannot hide behind the host install's own
 * `node_modules`.
 *
 * Not `vpx -p <tgz> <bin>`: that is pnpm's dlx, which keys a persistent cache
 * directory on the package spec and served stale content when the tarball was
 * rebuilt at the same path (measured), so a warm cache could test an old
 * build.
 */
function packedCommand(args: string[]): { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const binDir = path.join(CLI_HOST, "node_modules", ".bin");
  // `vpx` downloads a missing binary from the registry instead of failing, so
  // a host install that silently did not happen must stop the run here.
  if (!existsSync(path.join(binDir, "solidraw"))) {
    throw new Error(`the packed CLI is not installed at ${path.join(binDir, "solidraw")}`);
  }
  return {
    command: "vpx",
    args: ["solidraw", ...args],
    cwd: project,
    env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
  };
}

function topLevelModules(dir: string): string[] {
  const nm = path.join(dir, "node_modules");
  // pnpm keeps its layout in dot entries (`.pnpm`, `.modules.yaml`); the
  // packages a project declares are the named ones.
  return readdirSync(nm)
    .filter((name) => name !== ".bin" && !name.startsWith("."))
    .sort();
}

/**
 * True when a response URL loads the `solid-js` package itself.
 *
 * A pnpm virtual-store directory embeds its peer dependencies in the name
 * (`vite-plugin-solidraw@file+…_solid-js@1.9.20_vite@6.3.5`), so a substring
 * match on "solid-js" would also match unrelated packages that merely peer on
 * it. The package a `/node_modules/` path serves is the segment after the
 * last `/node_modules/`; only that segment decides.
 *
 * A prebundled dep (`/.vite/deps/solid-js.js`, `node_modules/.vite/deps/…`,
 * or the CLI's own cache dir `…/solidraw-vite/<hash>/deps/solid-js.js`) has no
 * such segment and names the package in the file name instead. Those match
 * here so the caller can collect and then reject them: `projectSolidPlugin`
 * excludes solid-js from `optimizeDeps`, so a prebundled solid-js means that
 * exclusion broke.
 *
 * The pathname is parsed before it is decoded: decoding first would turn an
 * encoded `?` or `#` into a real delimiter and truncate the path.
 */
function loadsSolidJs(url: string): boolean {
  if (!/^https?:/i.test(url)) return false;
  const pathname = decodeURIComponent(new URL(url).pathname);
  const marker = "/node_modules/";
  const at = pathname.lastIndexOf(marker);
  let rest = at === -1 ? pathname : pathname.slice(at + marker.length);
  if (rest.startsWith(".vite/deps/")) rest = rest.slice(".vite/deps/".length);
  else if (at !== -1) return rest.split("/")[0] === "solid-js";
  return /^(solid-js|solid_js)[\w.-]*\.js$/.test(rest.split("/").pop() ?? "");
}

/** Packages the editor/export runtime bundles; none may appear in a consumer install. */
const EDITOR_ONLY_PACKAGES = new Set([
  "vite",
  "vite-plugin-solid",
  "vite-plugin-solidraw",
  "playwright",
  "playwright-core",
]);

/**
 * Editor/export package directories anywhere under node_modules (not a cache
 * folder). In a pnpm install every package is a real directory below
 * `node_modules/.pnpm`, so walking real directories finds a leak even though
 * the top-level entries are symlinks.
 */
function editorPackageDirs(dir: string): string[] {
  const hits: string[] = [];
  const stack = [path.join(dir, "node_modules")];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (EDITOR_ONLY_PACKAGES.has(entry.name)) {
        hits.push(path.join(current, entry.name));
      }
      if (entry.name !== ".bin" && entry.name !== ".vite") stack.push(path.join(current, entry.name));
    }
  }
  return hits;
}

function assertProjectHasNoVite(dir: string, label: string) {
  const listed = topLevelModules(dir);
  console.log(`consumer ${label} node_modules:\n${listed.join("\n")}`);
  expect(listed, label).toContain("solid-js");
  expect(listed, label).not.toContain("vite");
  expect(listed, label).not.toContain("react");
  expect(listed, label).not.toContain("tldraw");
  expect(listed, label).not.toContain("pele");
  expect(listed, label).not.toContain("playwright");
  expect(listed, label).not.toContain("playwright-core");
  expect(listed, label).not.toContain("@playwright");
  expect(listed, label).not.toContain("solidraw");
  expect(editorPackageDirs(dir), label).toEqual([]);
}

async function waitForEditor(page: Page) {
  await page.waitForFunction(
    () => {
      const ed = (window as any).__solidrawEditor;
      return ed && ed.getPages().length > 0 && ed.getCurrentPageShapes().some((s: any) => s.meta?.solidrawKey);
    },
    { timeout: 60_000 },
  );
}

/**
 * The packed export command reuses a shared daemon; it must be stopped through
 * the same packed CLI (same install, same cwd and env) that started it.
 */
function stopPackedDaemon(): void {
  // Called from afterAll, which also runs when beforeAll threw before the
  // project existed; there is nothing to stop then.
  if (!existsSync(CLI_HOST) || !project || !existsSync(project)) return;
  try {
    const { command, args, cwd, env } = packedCommand(["export", "--stop"]);
    execFileSync(command, args, { cwd, env, stdio: "ignore", timeout: 120_000 });
  } catch {
    /* no packed export ran, or the daemon was already gone */
  }
}

test.describe("packed CLI consumer", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  // Packing plus a cold install of the tarball's dependency tree can exceed the
  // config's 120s hook timeout. The test budget below is 300s, so give setup
  // the same room; the readiness timer inside caps it. Only
  // test.setTimeout() inside the hook does that: Playwright ignores a trailing
  // timeout argument to beforeAll.
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    freePort(PORT);

    // Pack at a fixed path. Clearing last run's tarballs keeps the directory to
    // exactly the two of the current version.
    mkdirSync(PACK_DIR, { recursive: true });
    for (const entry of readdirSync(PACK_DIR)) {
      if (entry.endsWith(".tgz")) rmSync(path.join(PACK_DIR, entry), { force: true });
    }
    const packed = execFileSync(process.execPath, ["packages/solidraw/pack.mjs", PACK_DIR], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 180_000,
    });
    const tgzLine = packed.split("\n").find((line) => line.startsWith("SOLIDRAW_TGZ="));
    if (!tgzLine) throw new Error(`pack did not print SOLIDRAW_TGZ\n${packed}`);
    tgz = tgzLine.slice("SOLIDRAW_TGZ=".length).trim();

    // The host install stands in for the old `npx --package <tgz>`: the CLI and
    // its dependency tree live outside the consumer project, so the project's
    // node_modules stays free of Vite and the editor.
    mkdirSync(CLI_HOST, { recursive: true });
    // Without its own workspace root, pnpm treats the host as a member of the
    // monorepo workspace ("Scope: all 4 workspace projects") and installs
    // nothing here.
    writeFileSync(path.join(CLI_HOST, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(
      path.join(CLI_HOST, "package.json"),
      JSON.stringify(
        {
          name: "solidraw-cli-host",
          private: true,
          type: "module",
          packageManager: PACKAGE_MANAGER,
          dependencies: { solidraw: `file:${tgz}` },
        },
        null,
        2,
      ) + "\n",
    );
    // The host depends on the CLI tarball, which depends on the plugin tarball
    // by path. pnpm reuses a lockfile entry whose spec is unchanged, so a
    // plugin-only rebuild (byte-identical CLI tarball, new plugin tarball)
    // resolves to the old plugin and would silently test a stale build.
    // Dropping the lockfile whenever either tarball's bytes change forces a
    // fresh resolution; an unchanged pair keeps the lockfile and its no-op
    // install.
    //
    // The record of "what the host was installed from" is written only after
    // the install and the bin check succeed. Written before, a failed or
    // interrupted install would leave it claiming the new hashes, so the next
    // run would keep the half-updated lockfile and never re-resolve.
    const hashes = Object.fromEntries(
      readdirSync(PACK_DIR)
        .filter((entry) => entry.endsWith(".tgz"))
        .sort()
        .map((entry) => [entry, createHash("sha256").update(readFileSync(path.join(PACK_DIR, entry))).digest("hex")]),
    );
    const previous = existsSync(PACK_HASHES) ? readFileSync(PACK_HASHES, "utf8") : "";
    const changed = JSON.stringify(hashes) !== previous.replace(/\n$/, "");
    if (changed) {
      rmSync(path.join(CLI_HOST, "pnpm-lock.yaml"), { force: true });
      rmSync(PACK_HASHES, { force: true });
    }
    pnpm(CLI_HOST, ["install", "--prefer-offline"]);
    const packedBin = path.join(CLI_HOST, "node_modules", ".bin", "solidraw");
    if (!existsSync(packedBin)) throw new Error(`the packed CLI did not install a solidraw bin at ${packedBin}`);
    if (changed) writeFileSync(PACK_HASHES, JSON.stringify(hashes) + "\n");

    project = path.join(tmpdir(), `solidraw-consumer-${process.pid}`);
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify(
        {
          name: "solidraw-consumer",
          private: true,
          type: "module",
          packageManager: PACKAGE_MANAGER,
          dependencies: { "solid-js": "^2.0.3" },
        },
        null,
        2,
      ) + "\n",
    );
    pnpm(project, ["install", "--prefer-offline"]);
    assertProjectHasNoVite(project, "after consumer install");

    mkdirSync(path.join(project, "pages"), { recursive: true });
    mkdirSync(path.join(project, "components"), { recursive: true });
    writeFileSync(
      path.join(project, "components/Badge.tsx"),
      `import { createSignal, onSettled } from "solid-js";

export default function Badge() {
  const [n, setN] = createSignal(1);
  onSettled(() => { setN(2); });
  return <text x={40} y={120}>{String(n())}</text>;
}
`,
    );
    writeFileSync(
      path.join(project, "pages/index.tsx"),
      `import Badge from "../components/Badge";

export const name = "Home";

export default function Home() {
  return (
    <frame name="Home" w={640} h={420}>
      <text x={48} y={48}>Hello</text>
      <Badge />
    </frame>
  );
}
`,
    );
    writeFileSync(
      path.join(project, "pages/about.tsx"),
      `export const name = "About";

export default function About() {
  return (
    <frame name="About" w={420} h={280}>
      <text x={32} y={40}>About this project</text>
      <mermaid x={32} y={100} code={"flowchart LR\\n A[Local Pele] --> B[Only Solid]"} />
    </frame>
  );
}
`,
    );

    const open = packedCommand(["open", ".", "--port", String(PORT), "--host", "127.0.0.1", "--no-open"]);
    child = spawn(open.command, open.args, {
      cwd: open.cwd,
      detached: true,
      env: open.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (buf) => {
      log += buf.toString();
    });
    child.stderr?.on("data", (buf) => {
      log += buf.toString();
    });
    let readySettled = false;
    const exit = new Promise<never>((_, reject) => {
      child?.once("exit", (code) => {
        if (!readySettled) reject(new Error(`solidraw exited ${code}\n${log}`));
      });
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`solidraw did not print a URL\n${log}`)), 180_000);
      const check = () => {
        // Vite colours its URL, and the CLI's dependency path can arrive in a
        // separate stdout chunk. Both announcements are part of readiness here.
        const plainLog = stripVTControlCharacters(log);
        if (new RegExp(`Local:\\s+http://(localhost|127\\.0\\.0\\.1):${PORT}/`).test(plainLog) && plainLog.includes("solid-js")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child?.stdout?.on("data", check);
      child?.stderr?.on("data", check);
      check();
    });
    await Promise.race([ready, exit]);
    readySettled = true;
    assertProjectHasNoVite(project, "after CLI start");
    const solidLine = log.split("\n").find((line) => line.includes("solid-js"));
    expect(solidLine, log).toBeTruthy();
    expect(solidLine).toContain(path.join(project, "node_modules", "solid-js"));
    console.log(solidLine);
  });

  test.afterAll(async () => {
    stopPackedDaemon();
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      }
    }
    freePort(PORT);
    // The consumer project is per-run; the CLI host (and its store-hardlinked
    // install) is the warm cache the next run reuses.
    rmSync(project, { recursive: true, force: true });
    removeViteCacheDir(project);
  });

  test("canvas, page menu, draw writeback, and in-place hot update", async ({ page }) => {
    const urls: string[] = [];
    const solidUrls: string[] = [];
    page.on("response", (res) => {
      const url = res.url();
      urls.push(url);
      if (loadsSolidJs(url)) solidUrls.push(url);
    });

    await page.goto(`http://127.0.0.1:${PORT}/`);
    await expect(page.getByTestId("canvas")).toBeVisible({ timeout: 60_000 });
    await waitForEditor(page);

    await openPageMenu(page);
    await expect(page.getByTestId("page-menu.item").getByText("Home", { exact: true })).toBeVisible();
    await expect(page.getByTestId("page-menu.item").getByText("About", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await selectPageFromMenu(page, "About");
    await page.evaluate(() => { (window as any).__solidrawEditor.zoomToFit({ animation: { duration: 0 } }); });
    const picture = page.locator('.solidraw-mermaid-picture[data-mermaid-status="ready"]');
    await expect(picture).toBeVisible({ timeout: 30_000 });
    await expect(picture.locator("svg")).toBeVisible();
    await expect(picture).toContainText("Local Pele");

    await selectPageFromMenu(page, "Home");
    const indexFile = path.join(project, "pages/index.tsx");
    expect(readFileSync(indexFile, "utf8")).not.toMatch(/<rect[\s>]/);

    await expect
      .poll(async () => (await shapes(page))["components/Badge.tsx#0"]?.text, { timeout: 20_000 })
      .toBe("2");

    const hello = await shapes(page);
    const helloKey = Object.keys(hello).find((key) => hello[key]?.text === "Hello");
    expect(helloKey).toBeTruthy();
    const helloId = hello[helloKey!]!.id;

    await page.getByTestId("tools.rectangle").click();
    const draw = await page.evaluate(() => {
      const ed = (window as any).__solidrawEditor;
      const a = ed.pageToScreen({ x: 280, y: 180 });
      const b = ed.pageToScreen({ x: 420, y: 300 });
      return { ax: a.x, ay: a.y, bx: b.x, by: b.y };
    });
    await dragOnCanvas(page, { x: draw.ax, y: draw.ay }, { x: draw.bx, y: draw.by });
    await expect.poll(() => readFileSync(indexFile, "utf8"), { timeout: 20_000 }).toMatch(/<rect[\s>]/);
    await expect.poll(async () => (await shapes(page))[helloKey!]?.id, { timeout: 20_000 }).toBe(helloId);
    await expectEditorSyncIdle(page, { timeout: 60_000, ms: 600 });
    await expectNoUnmanagedShapes(page);

    const beforeEvents = (await metrics(page)).sceneChangeEvents;
    const original = readFileSync(indexFile, "utf8");
    const next = original.replace('>Hello</text>', '>Hello disk</text>');
    expect(next).not.toBe(original);
    writeFileSync(indexFile, next);
    await expect
      .poll(async () => {
        const disk = readFileSync(indexFile, "utf8").includes('>Hello disk</text>') ? "kept" : "reverted";
        const text = (await shapes(page))[helloKey!]?.text ?? "";
        const events = (await metrics(page)).sceneChangeEvents - beforeEvents;
        return `${text}/${disk}/events=${events}`;
      }, { timeout: 20_000 })
      .toMatch(/^Hello disk\/kept\/events=[1-9]\d*$/);
    expect((await shapes(page))[helloKey!]?.id).toBe(helloId);

    expect(solidUrls.length).toBeGreaterThan(0);
    // The plugin the CLI loads is the one from the installed tarball, served
    // from the host install; the consumer project supplies only its own
    // sources and its solid-js. A URL under the repo's `packages/` would mean
    // the test loaded workspace sources instead of the packed package.
    const repoPackages = path.join(REPO, "packages");
    const pluginUrls = urls.filter((url) => decodeURIComponent(url).includes("vite-plugin-solidraw"));
    expect(pluginUrls.length, "the page loaded the packed plugin").toBeGreaterThan(0);
    for (const url of pluginUrls) {
      const decoded = decodeURIComponent(url);
      expect(decoded, "the plugin loads from the installed package").toContain(CLI_HOST);
      expect(decoded, "the plugin does not load from repo sources").not.toContain(repoPackages);
      expect(decoded, "the plugin is installed, not a workspace link").toContain(
        path.join(CLI_HOST, "node_modules", ".pnpm"),
      );
    }
    for (const url of urls) {
      const decoded = decodeURIComponent(url);
      expect(decoded, `${url} must not load repo sources`).not.toContain(repoPackages);
      expect(decoded).not.toContain("/_npx/");
    }
    for (const url of solidUrls) {
      // Parse before decoding, so an encoded `/` in the path (the pnpm layout
      // is percent-encoded) is decoded but an encoded `?`/`#` cannot truncate
      // the pathname.
      const pathname = decodeURIComponent(new URL(url).pathname);
      const decoded = decodeURIComponent(url);
      expect(decoded, "solid-js comes from the consumer project").not.toContain(CLI_HOST);
      // Every prebundled shape is rejected first, so the failure names the
      // cause. `projectSolidPlugin` excludes solid-js from `optimizeDeps`, so a
      // dep-optimizer id means that exclusion broke; the CLI's cache dir
      // (`viteCacheDir()` → `<tmp>/solidraw-vite/<hash>`) is outside the
      // project, so its `deps/…` output cannot be the project's solid-js.
      expect(pathname, "solid-js is not prebundled").not.toMatch(
        /(^|\/)\.vite\/deps\/|\/solidraw-vite\/.*\/deps\//,
      );
      // Vite serves the project's solid-js through the project root, either as
      // an absolute `/@fs/<project>/…` path or as a project-relative one that
      // walks the pnpm layout (`/node_modules/.pnpm/solid-js@2.0.3/
      // node_modules/solid-js/dist/dev.js`). Neither may point into the CLI
      // host install, and a project-relative URL must still name solid-js
      // after its last `/node_modules/`.
      if (pathname.startsWith("/@fs/")) {
        expect(pathname, "solid-js is served from the consumer project").toContain(project);
        expect(pathname).toContain("/node_modules/solid-js/");
        continue;
      }
      expect(pathname, "solid-js is served from the project's node_modules").toMatch(/^\/node_modules\//);
      const at = pathname.lastIndexOf("/node_modules/");
      expect(pathname.slice(at + "/node_modules/".length).split("/")[0]).toBe("solid-js");
    }
    console.log("consumer plugin urls:\n" + pluginUrls.join("\n"));
  });

  test("packed editor selects ?page= and keeps the URL on the active page", async ({ page }) => {
    await page.goto(`http://127.0.0.1:${PORT}/?page=About`);
    await waitForEditor(page);
    await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "About", {
      timeout: 60_000,
    });

    await selectPageFromMenu(page, "Home");
    await expect.poll(() => new URL(page.url()).searchParams.get("page")).toBe("index");
    await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "Home", {
      timeout: 60_000,
    });
  });

  test("packed CLI open --page boots the requested page without a URL parameter", async ({ page }) => {
    const port = await reserveFreePort();
    const open = packedCommand([
      "open",
      ".",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--no-open",
      "--page",
      "About",
    ]);
    let childLog = "";
    const proc = spawn(open.command, open.args, {
      cwd: open.cwd,
      detached: true,
      env: open.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout?.on("data", (buf) => {
      childLog += buf.toString();
    });
    proc.stderr?.on("data", (buf) => {
      childLog += buf.toString();
    });
    const exited = new Promise<never>((_, reject) => {
      proc.once("exit", (code) => reject(new Error(`solidraw open --page exited ${code}\n${childLog}`)));
    });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`solidraw open --page did not print a URL\n${childLog}`)), 180_000);
      const check = () => {
        if (new RegExp(`Local:\\s+http://(localhost|127\\.0\\.0\\.1):${port}/`).test(stripVTControlCharacters(childLog))) {
          clearTimeout(timer);
          resolve();
        }
      };
      proc.stdout?.on("data", check);
      proc.stderr?.on("data", check);
      check();
    });
    try {
      await Promise.race([ready, exited]);
      await page.goto(`http://127.0.0.1:${port}/`);
      await waitForEditor(page);
      await page.waitForFunction(() => (window as any).__solidrawEditor.getCurrentPage().name === "About", {
        timeout: 60_000,
      });
      const plain = stripVTControlCharacters(childLog);
      expect(plain).toContain("solid-js");
      expect(plain).toContain('page "About" (about)');
    } finally {
      try {
        process.kill(-proc.pid!, "SIGTERM");
      } catch {
        proc.kill("SIGTERM");
      }
      freePort(port);
    }
  });

  test("packed CLI exports the Mermaid About page as PNG and SVG and honours appearance flags", async ({ page }) => {
    const exportsDir = path.join(project, "exports");

    const runPackedExport = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const packed = packedCommand(["export", ".", "-o", exportsDir, ...args]);
        const proc = spawn(packed.command, packed.args, {
          cwd: packed.cwd,
          env: packed.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout?.on("data", (buf) => {
          stdout += buf.toString();
        });
        proc.stderr?.on("data", (buf) => {
          stderr += buf.toString();
        });
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error(`packed solidraw export did not exit\n${stdout}\n${stderr}`));
        }, 180_000);
        proc.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      });

    const resultPaths = (
      result: { code: number | null; stdout: string; stderr: string },
      expected: string[],
    ): string[] => {
      expect(result.code, result.stderr).toBe(0);
      const lines = result.stdout.split("\n");
      expect(lines.pop(), `stdout must end with a newline: ${JSON.stringify(result.stdout)}`).toBe("");
      expect(lines.map((line) => path.basename(line))).toEqual(expected);
      for (const line of lines) {
        expect(path.isAbsolute(line), line).toBe(true);
        expect(existsSync(line), line).toBe(true);
      }
      return lines;
    };

    const pngFiles = resultPaths(await runPackedExport(["--page", "About", "-n", "about"]), ["about.png"]);
    const png = await probePng(page, pngFiles[0]!);
    expect([png.width, png.height], "a lone frame keeps its bounds").toEqual([420, 280]);
    expect(png.gridNonBackground, "the exported page is not blank").toBeGreaterThan(5);

    const svgFiles = resultPaths(await runPackedExport(["--page", "About", "-n", "about", "-f", "svg"]), [
      "about.svg",
    ]);
    const svg = await probeSvg(page, svgFiles[0]!, {
      present: ["Local Pele"],
      absent: ["Loading diagram font"],
    });
    expect(svg.parserError).toBeNull();
    expect(svg.tag).toBe("svg");
    expect([Math.round(svg.width), Math.round(svg.height)]).toEqual([420, 280]);
    expect(svg.present["Local Pele"], "the Mermaid layout was awaited").toBe(true);
    expect(svg.absent["Loading diagram font"]).toBe(false);

    const darkFiles = resultPaths(
      await runPackedExport(["--page", "About", "-n", "dark", "--dark", "--scale", "2"]),
      ["dark.png"],
    );
    const dark = await probePng(page, darkFiles[0]!);
    expect([dark.width, dark.height], "exactly double the scale-1 PNG").toEqual([840, 560]);
    expect(dark.corner[3]).toBe(255);
    expect(luminance(dark.corner), `dark corner ${JSON.stringify(dark.corner)}`).toBeLessThan(64);
    expect(luminance(png.corner), "the default background is light").toBeGreaterThan(200);

    const clearFiles = resultPaths(await runPackedExport(["--page", "About", "-n", "clear", "--transparent"]), [
      "clear.png",
    ]);
    const clear = await probePng(page, clearFiles[0]!);
    expect([clear.width, clear.height]).toEqual([420, 280]);
    expect(clear.corner[3], "transparent background corner").toBe(0);
    expect(clear.gridOpaque, "content is still drawn").toBeGreaterThan(0);

    assertProjectHasNoVite(project, "after packed export");
  });

  test("packed CLI prints the bundled skill manual and ships it in the package", () => {
    // The manual is loaded relative to the packed package root, so a `files`
    // entry or pack.mjs copy that misses it shows up here as a missing file.
    const { command, args, cwd, env } = packedCommand(["skill"]);
    const stdout = execFileSync(command, args, { cwd, env, encoding: "utf8", timeout: 60_000 });
    const repoManual = readFileSync(path.join(REPO, "packages/solidraw/SKILL.md"), "utf8");
    expect(stdout).toBe(repoManual.replace(/\n*$/, "\n"));
    expect(stdout.endsWith("\n\n"), "exactly one trailing newline").toBe(false);

    // The packed install carries the file itself, not just the build output.
    const packedSkill = path.join(CLI_HOST, "node_modules/solidraw/SKILL.md");
    expect(existsSync(packedSkill), `packed SKILL.md at ${packedSkill}`).toBe(true);
    expect(readFileSync(packedSkill, "utf8")).toBe(repoManual);
  });

  test("packed CLI keeps Commander's help, version, and agent nudge", () => {
    const runPacked = (args: string[]): { code: number; stdout: string; stderr: string } => {
      const packed = packedCommand(args);
      try {
        const stdout = execFileSync(packed.command, packed.args, {
          cwd: packed.cwd,
          env: packed.env,
          encoding: "utf8",
          timeout: 60_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { code: 0, stdout, stderr: "" };
      } catch (error) {
        const failed = error as { status?: number; stdout?: string; stderr?: string };
        return { code: failed.status ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
      }
    };

    const bare = runPacked([]);
    expect(bare.code, "a bare solidraw exits 1").toBe(1);
    expect(bare.stdout, "bare help goes to stderr").toBe("");
    expect(bare.stderr).toContain("Usage: solidraw [options] [command]");

    for (const command of [["--help"], ["open", "--help"], ["export", "--help"]]) {
      const result = runPacked(command);
      expect(result.code, command.join(" ")).toBe(0);
      expect(result.stdout, command.join(" ")).toContain("npx solidraw skill");
    }
    expect(runPacked(["skill", "--help"]).stdout).not.toContain("npx solidraw skill");

    for (const flag of ["-v", "-V", "--version"]) {
      const version = runPacked([flag]);
      expect(version.code, flag).toBe(0);
      expect(version.stdout.trim(), flag).toMatch(/^\d+\.\d+\.\d+/);
    }
    for (const command of ["open", "export", "skill"]) {
      for (const flag of ["-v", "-V", "--version"]) {
        const version = runPacked([command, flag]);
        expect(version.code, `${command} ${flag}`).toBe(0);
        expect(version.stdout.trim(), `${command} ${flag}`).toMatch(/^\d+\.\d+\.\d+/);
      }
    }
    // `init` moved to `create-solidraw`; the old subcommand is gone.
    const removed = runPacked(["init"]);
    expect(removed.code, "init was removed").toBe(1);
    expect(removed.stderr).toContain("unknown command");

    // The packed CLI no longer carries the scaffolding template or init module.
    const installed = path.join(CLI_HOST, "node_modules/solidraw");
    expect(existsSync(path.join(installed, "template")), "template is not packed").toBe(false);
    expect(existsSync(path.join(installed, "dist/init.js")), "init is not built").toBe(false);
  });

  test("packed CLI fails fast for an uninitialized --scratch on open, export, and upgrade", () => {
    const home = mkdtempSync(path.join(tmpdir(), "solidraw-packed-home-"));
    const run = (args: string[]): { code: number; stdout: string; stderr: string } => {
      const packed = packedCommand(args);
      try {
        const stdout = execFileSync(packed.command, packed.args, {
          cwd: packed.cwd,
          env: { ...packed.env, HOME: home, USERPROFILE: home },
          encoding: "utf8",
          timeout: 60_000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { code: 0, stdout, stderr: "" };
      } catch (error) {
        const failed = error as { status?: number; stdout?: string; stderr?: string };
        return { code: failed.status ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
      }
    };
    try {
      for (const command of [["open", "--scratch", "--no-open"], ["export", "--scratch"], ["upgrade", "--scratch"]]) {
        const result = run(command);
        expect(result.code, command.join(" ")).toBe(1);
        expect(result.stdout, command.join(" ")).toBe("");
        expect(result.stderr, command.join(" ")).toContain("~/.solidraw/scratchpad");
        expect(result.stderr, command.join(" ")).toContain("npm create solidraw@latest -- --scratch");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
