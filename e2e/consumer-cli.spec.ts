import { expect, test, type Page } from "@playwright/test";
import { execFileSync, execSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { probePng, probeSvg, type Rgba } from "./export-cli-harness.ts";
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

let project = "";
let packDir = "";
let tgz = "";
/**
 * Private npm cache for every npm/npx call in this spec. npx keys its install
 * dir on the package spec, and the tarball path is unique per run, so with the
 * default ~/.npm each run left a ~170 MB `_npx/<hash>` install (plus the
 * download cache) behind forever. A shared per-run cache keeps the npx install
 * key stable across the spec's calls and is removed in afterAll.
 */
let npmCache = "";
const npmEnv = () => ({
  ...process.env,
  npm_config_cache: npmCache,
  npm_config_update_notifier: "false",
  BROWSER: "none",
});
let child: ChildProcess | null = null;
let log = "";

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function freePort(port: number) {
  try {
    const pids = execSync(`lsof -ti:${port} -sTCP:LISTEN 2>/dev/null`, { encoding: "utf8" }).trim();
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

function topLevelModules(dir: string): string[] {
  const nm = path.join(dir, "node_modules");
  return readdirSync(nm).filter((name) => name !== ".bin").sort();
}

/** Packages the editor/export runtime bundles; none may appear in a consumer install. */
const EDITOR_ONLY_PACKAGES = new Set([
  "vite",
  "vite-plugin-solid",
  "vite-plugin-solidraw",
  "playwright",
  "playwright-core",
]);

/** Editor/export package directories anywhere under node_modules (not a cache folder). */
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
 * the same packed CLI (same install key, same temp env) before the npx install
 * and the tarball are removed.
 */
function stopPackedDaemon(): void {
  if (!tgz || !project || !existsSync(project)) return;
  try {
    execFileSync("npx", ["--yes", "--package", tgz, "solidraw", "export", "--stop"], {
      cwd: project,
      env: npmEnv(),
      stdio: "ignore",
      timeout: 120_000,
    });
  } catch {
    /* no packed export ran, or the daemon was already gone */
  }
}

test.describe("packed CLI consumer", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });

  // Packing plus the consumer's npx install of the tarball's dependency tree can
  // exceed the config's 120s hook timeout on a cold cache. The test budget below
  // is 300s, so give setup the same room; the readiness timer inside caps it.
  // Only test.setTimeout() inside the hook does that: Playwright ignores a
  // trailing timeout argument to beforeAll.
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    freePort(PORT);
    npmCache = mkdtempSync(path.join(tmpdir(), "solidraw-npm-cache-"));
    packDir = path.join(tmpdir(), `solidraw-pack-${process.pid}`);
    rmSync(packDir, { recursive: true, force: true });
    mkdirSync(packDir, { recursive: true });
    const packed = execSync(`node packages/solidraw/pack.mjs ${JSON.stringify(packDir)}`, {
      cwd: REPO,
      encoding: "utf8",
      env: npmEnv(),
    });
    const tgzLine = packed.split("\n").find((line) => line.startsWith("SOLIDRAW_TGZ="));
    if (!tgzLine) throw new Error(`pack did not print SOLIDRAW_TGZ\n${packed}`);
    tgz = tgzLine.slice("SOLIDRAW_TGZ=".length).trim();

    project = path.join(tmpdir(), `solidraw-consumer-${process.pid}`);
    rmSync(project, { recursive: true, force: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      path.join(project, "package.json"),
      JSON.stringify({ name: "solidraw-consumer", private: true, type: "module", dependencies: { "solid-js": "1.9.9" } }, null, 2) + "\n",
    );
    execSync("npm install --no-fund --no-audit", { cwd: project, env: npmEnv(), stdio: "inherit" });
    assertProjectHasNoVite(project, "after npm install");

    mkdirSync(path.join(project, "pages"), { recursive: true });
    mkdirSync(path.join(project, "components"), { recursive: true });
    writeFileSync(
      path.join(project, "components/Badge.tsx"),
      `import { createSignal, onMount } from "solid-js";

export default function Badge() {
  const [n, setN] = createSignal(1);
  onMount(() => setN(2));
  return <text x={40} y={120} text={String(n())} />;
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
      <text x={48} y={48} text="Hello" />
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
      <text x={32} y={40} text="About this project" />
      <mermaid x={32} y={100} code={"flowchart LR\\n A[Local Pele] --> B[Only Solid]"} />
    </frame>
  );
}
`,
    );

    child = spawn(
      "npx",
      ["--yes", "--package", tgz, "solidraw", "open", ".", "--port", String(PORT), "--host", "127.0.0.1", "--no-open"],
      {
        cwd: project,
        detached: true,
        env: npmEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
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
    rmSync(project, { recursive: true, force: true });
    removeViteCacheDir(project);
    rmSync(packDir, { recursive: true, force: true });
    if (npmCache) rmSync(npmCache, { recursive: true, force: true });
  });

  test("canvas, page menu, draw writeback, and in-place hot update", async ({ page }) => {
    const solidUrls: string[] = [];
    page.on("response", (res) => {
      const url = res.url();
      if (url.includes("solid-js") || url.includes("solid_js")) solidUrls.push(url);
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
    const next = original.replace('text="Hello"', 'text="Hello disk"');
    expect(next).not.toBe(original);
    writeFileSync(indexFile, next);
    await expect
      .poll(async () => {
        const disk = readFileSync(indexFile, "utf8").includes('text="Hello disk"') ? "kept" : "reverted";
        const text = (await shapes(page))[helloKey!]?.text ?? "";
        const events = (await metrics(page)).sceneChangeEvents - beforeEvents;
        return `${text}/${disk}/events=${events}`;
      }, { timeout: 20_000 })
      .toMatch(/^Hello disk\/kept\/events=[1-9]\d*$/);
    expect((await shapes(page))[helloKey!]?.id).toBe(helloId);

    expect(solidUrls.length).toBeGreaterThan(0);
    for (const url of solidUrls) {
      const decoded = decodeURIComponent(url);
      expect(decoded).not.toContain("/_npx/");
      expect(decoded).not.toContain("vite-plugin-solidraw");
      if (decoded.includes("/@fs/")) expect(decoded).toContain(project);
    }
    console.log("consumer solid-js urls:\n" + solidUrls.join("\n"));
  });

  test("packed CLI exports the Mermaid About page as PNG and SVG and honours appearance flags", async ({ page }) => {
    const exportsDir = path.join(project, "exports");

    const runPackedExport = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const proc = spawn(
          "npx",
          ["--yes", "--package", tgz, "solidraw", "export", ".", "-o", exportsDir, ...args],
          {
            cwd: project,
            env: npmEnv(),
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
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
});
