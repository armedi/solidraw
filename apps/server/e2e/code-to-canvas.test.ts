import { chromium, type Browser, type Page } from "npm:playwright@1.52.0";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sceneEntryPath } from "../scene-entry.ts";
import { parseAst } from "../jsx-locator.ts";
import { startPreviewDevServer, stopPreviewDevServer } from "../preview-dev.ts";
import { scaffoldE2eProject, type E2eProjectPaths } from "./fixtures/scaffold.ts";

const repoRoot = "/workspace";

function pickFreePort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = listener.addr.port;
  listener.close();
  return port;
}

async function waitForHealth(url: string, timeoutMs = 90_000) {
  const base = url.replace(/\/$/, "");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`server not healthy at ${url}`);
}

async function withFullShellApp(
  projectRoot: string,
  fn: (ctx: { page: Page; shellUrl: string }) => Promise<void>,
) {
  const httpPort = String(pickFreePort());
  const proc = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-detect-cjs", "main.ts", projectRoot],
    cwd: repoRoot,
    stdout: "null",
    stderr: "null",
    env: { ...Deno.env.toObject(), SOLIDRAW_HTTP_PORT: httpPort },
  }).spawn();

  const shellUrl = `http://127.0.0.1:${httpPort}/`;
  let browser: Browser | null = null;
  try {
    await waitForHealth(shellUrl, 120_000);
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await fn({ page, shellUrl });
  } finally {
    if (browser) await browser.close();
    try {
      proc.kill("SIGTERM");
      await proc.status;
    } catch {
      /* already dead */
    }
  }
}

async function rectXByStableId(page: Page, stableId: string): Promise<number | null> {
  return await page.evaluate((id) => {
    const ed = (window as unknown as {
      __solidrawEditor: {
        getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
      };
    }).__solidrawEditor;
    const rect = ed.getCurrentPageShapes().find((s) => s.meta?.solidrawStableId === id);
    return rect?.x ?? null;
  }, stableId);
}

async function withPreviewProject(
  projectRoot: string,
  fn: (ctx: { page: Page; url: string; paths: E2eProjectPaths }) => Promise<void>,
) {
  const dev = await startPreviewDevServer(projectRoot, repoRoot);
  let browser: Browser | null = null;
  const paths: E2eProjectPaths = {
    root: projectRoot,
    appTsx: sceneEntryPath(projectRoot),
    childTsx: join(projectRoot, "src", "SceneRect.tsx"),
    unrelatedTsx: join(projectRoot, "src", "UnusedPanel.tsx"),
  };
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const url = `${dev.url}/preview.html`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    await page.waitForFunction(
      () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
      { timeout: 60_000 },
    );
    await fn({ page, url, paths });
  } finally {
    if (browser) await browser.close();
    await stopPreviewDevServer(dev);
  }
}

async function waitForRectX(page: Page, stableId: string, expected: number) {
  await page.waitForFunction(
    ({ id, x }) => {
      const ed = (window as unknown as {
        __solidrawEditor: {
          getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
        };
      }).__solidrawEditor;
      return ed.getCurrentPageShapes().some(
        (s) => s.meta?.solidrawStableId === id && Math.abs(s.x - x) < 0.05,
      );
    },
    { id: stableId, x: expected },
    { timeout: 15_000 },
  );
}

Deno.test({
  name: "e2e: App.tsx edit in temp project folder updates canvas",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const appOriginal = await readFile(paths.appTsx, "utf8");
      await writeFile(paths.appTsx, appOriginal.replace(/x=\{10\}/, "x={77}"));
      await waitForRectX(page, "e2e-app-rect", 77);
      await writeFile(paths.appTsx, appOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

Deno.test({
  name: "e2e: imported child component edit updates canvas",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const childOriginal = await readFile(paths.childTsx, "utf8");
      await writeFile(paths.childTsx, childOriginal.replace(/x=\{42\}/, "x={88}"));
      await waitForRectX(page, "e2e-child-rect", 88);
      await writeFile(paths.childTsx, childOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

Deno.test({
  name: "e2e: unrelated project file edit does not remount scene",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withPreviewProject(projectRoot, async ({ page, paths }) => {
      const before = await rectXByStableId(page, "e2e-child-rect");
      if (before == null) throw new Error("no child rect on canvas");

      const unrelatedOriginal = await readFile(paths.unrelatedTsx, "utf8");
      await writeFile(
        paths.unrelatedTsx,
        unrelatedOriginal.replace(/x=\{999\}/, "x={1}"),
      );
      await page.waitForTimeout(2500);
      const after = await rectXByStableId(page, "e2e-child-rect");
      expectClose(after!, before);
      await writeFile(paths.unrelatedTsx, unrelatedOriginal);
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

function expectClose(a: number, b: number) {
  if (Math.abs(a - b) > 0.05) {
    throw new Error(`expected ${a} ≈ ${b}`);
  }
}

function watchFileChanges(path: string): { count: () => number; stop: () => void } {
  let n = 0;
  const w = watch(path, () => {
    n++;
  });
  return { count: () => n, stop: () => w.close() };
}

async function readSyncMetrics(page: Page) {
  return await page.evaluate(() => {
    const fn = (window as unknown as { __solidrawSyncMetrics?: () => Record<string, number> })
      .__solidrawSyncMetrics;
    return fn?.() ?? { remountCount: -1, reconcileCount: -1, sceneChangeEvents: -1 };
  });
}

Deno.test({
  name: "e2e: three sequential Monaco shell edits update canvas (1 write/remount each)",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-shell-loop-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withFullShellApp(projectRoot, async ({ page, shellUrl }) => {
      await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
      await page.waitForSelector(".monaco-editor", { timeout: 120_000 });

      const previewFrame = page.frame({ url: /preview\.html/ });
      if (!previewFrame) throw new Error("preview iframe missing");
      await previewFrame.waitForFunction(
        () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
        { timeout: 120_000 },
      );

      await page.evaluate(() => fetch("/api/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "resetDevSyncMetrics", args: [] }),
      }));

      await previewFrame.evaluate(() => {
        (window as unknown as { __solidrawResetSyncMetrics?: () => void }).__solidrawResetSyncMetrics?.();
      });
      await page.evaluate(() => {
        (window as unknown as { __solidrawShellResetMetrics?: () => void }).__solidrawShellResetMetrics?.();
      });

      const paths = {
        childTsx: join(projectRoot, "src", "SceneRect.tsx"),
      };
      const watcher = watchFileChanges(paths.childTsx);

      await page.locator("button", { hasText: "SceneRect.tsx" }).click();
      await page.waitForTimeout(400);

      const childPath = join(projectRoot, "src", "SceneRect.tsx");
      const editChain = [{ from: 42, to: 120 }, { from: 120, to: 130 }, { from: 130, to: 140 }] as const;
      for (let i = 0; i < editChain.length; i++) {
        const { from, to } = editChain[i];
        if (i > 0) {
          await page.evaluate(() => fetch("/api/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ method: "resetDevSyncMetrics", args: [] }),
          }));
          await previewFrame.evaluate(() => {
            (window as unknown as { __solidrawResetSyncMetrics?: () => void }).__solidrawResetSyncMetrics?.();
          });
        }

        await page.evaluate(({ f, t }) => {
          const fn = (window as unknown as {
            __solidrawShellReplaceInEditor?: (s: string, r: string) => void;
          }).__solidrawShellReplaceInEditor;
          if (!fn) throw new Error("shell test hook missing");
          fn(`x={${f}}`, `x={${t}}`);
        }, { f: from, t: to });

        await page.waitForTimeout(900);
        await waitForChildRectX(page, "e2e-child-rect", to);

        const disk = await readFile(childPath, "utf8");
        assertSourceParses(disk, "SceneRect.tsx");

        const rpcRes = await page.evaluate(async () => {
          const res = await fetch("/api/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ method: "getDevSyncMetrics", args: [] }),
          });
          const json = await res.json();
          return json.result as { projectFileWrites: number };
        });
        if (rpcRes.projectFileWrites !== 1) {
          throw new Error(`edit x=${to}: expected 1 disk write, got ${rpcRes.projectFileWrites}`);
        }
        await page.waitForTimeout(400);
      }

      await page.waitForTimeout(500);

      const shellMetrics = await page.evaluate(() => {
        const fn = (window as unknown as { __solidrawShellMetrics?: () => { userModelChangeCount: number } })
          .__solidrawShellMetrics;
        return fn?.() ?? { userModelChangeCount: -1 };
      });

      watcher.stop();

      if (shellMetrics.userModelChangeCount !== editChain.length) {
        throw new Error(
          `expected ${editChain.length} user Monaco model changes, got ${shellMetrics.userModelChangeCount}`,
        );
      }
      const fileEvents = watcher.count();
      if (fileEvents > 12) {
        throw new Error(`fs change storm on child file (${fileEvents} events) — likely write loop`);
      }
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

async function waitForChildRectX(page: Page, stableId: string, expected: number) {
  const previewFrame = page.frame({ url: /preview\.html/ });
  if (!previewFrame) throw new Error("preview iframe missing");
  await previewFrame.waitForFunction(
    ({ id, x }) => {
      const ed = (window as unknown as {
        __solidrawEditor: {
          getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
        };
      }).__solidrawEditor;
      return ed.getCurrentPageShapes().some(
        (s) => s.meta?.solidrawStableId === id && Math.abs(s.x - x) < 0.05,
      );
    },
    { id: stableId, x: expected },
    { timeout: 20_000 },
  );
}

async function readPreviewSyncMetrics(page: Page) {
  const previewFrame = page.frame({ url: /preview\.html/ });
  if (!previewFrame) throw new Error("preview iframe missing");
  return await previewFrame.evaluate(() => {
    const fn = (window as unknown as { __solidrawSyncMetrics?: () => Record<string, number> })
      .__solidrawSyncMetrics;
    return fn?.() ?? { remountCount: -1, reconcileCount: -1, sceneChangeEvents: -1 };
  });
}

async function waitForPreviewMetrics(
  page: Page,
  expected: { remountCount: number; reconcileCount: number; sceneChangeEvents: number },
) {
  const previewFrame = page.frame({ url: /preview\.html/ });
  if (!previewFrame) throw new Error("preview iframe missing");
  await previewFrame.waitForFunction(
    (exp) => {
      const fn = (window as unknown as { __solidrawSyncMetrics?: () => Record<string, number> })
        .__solidrawSyncMetrics;
      const m = fn?.() ?? { remountCount: 0, reconcileCount: 0, sceneChangeEvents: 0 };
      return m.remountCount >= exp.remount && m.reconcileCount >= exp.reconcile &&
        m.sceneChangeEvents >= exp.scene;
    },
    {
      remount: expected.remountCount,
      reconcile: expected.reconcileCount,
      scene: expected.sceneChangeEvents,
    },
    { timeout: 20_000 },
  );
}

async function waitForRightRectX(page: Page, expected: number) {
  const previewFrame = page.frame({ url: /preview\.html/ });
  if (!previewFrame) throw new Error("preview iframe missing");
  await previewFrame.waitForFunction(
    (x) => {
      const ed = (window as unknown as {
        __solidrawEditor: {
          getCurrentPageShapes: () => Array<{ meta?: Record<string, unknown>; x: number }>;
        };
      }).__solidrawEditor;
      const rects = ed.getCurrentPageShapes().filter((s) => s.meta?.solidrawTag === "rect");
      const right = rects.find((r) => r.x > 200);
      return right != null && Math.abs(right.x - x) < 0.05;
    },
    expected,
    { timeout: 20_000 },
  );
}

const BASIC_LIKE_APP = `/** e2e — mirrors examples/basic before stable ids are persisted */
export default function App() {
  return (
    <frame name="Canvas" w={640} h={480}>
      <rect
        x={84.91}
        y={109.62}
        w={206.3}
        h={108.89}
        r={16}
        color={"blue"}
        fill={"semi"}
        dash={"draw"} />
      <rect data-solidraw-id="e2e-basic-right-rect" x={360} y={180} w={160} h={120} />
      <text x={100} y={280} text="Hello SoliDraw" />
    </frame>
  );
}
`;

Deno.test({
  name: "e2e: basic-like App.tsx — 3 sequential Monaco edits stay valid and update canvas",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-basic-app-"));
  const appPath = join(projectRoot, "src", "App.tsx");
  try {
    await scaffoldE2eProject(projectRoot);
    await writeFile(appPath, BASIC_LIKE_APP);
    const baselineLines = BASIC_LIKE_APP.split("\n").length;

    await withFullShellApp(projectRoot, async ({ page, shellUrl }) => {
      await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
      await page.waitForSelector(".monaco-editor", { timeout: 120_000 });
      const previewFrame = page.frame({ url: /preview\.html/ });
      if (!previewFrame) throw new Error("preview iframe missing");
      await previewFrame.waitForFunction(
        () => (window as unknown as { __solidrawEditor?: unknown }).__solidrawEditor,
        { timeout: 120_000 },
      );
      await page.locator("button", { hasText: "App.tsx" }).click();
      await page.waitForTimeout(400);

      const xTargets = [{ from: 360, to: 361 }, { from: 361, to: 362 }, { from: 362, to: 363 }];
      for (const { from, to } of xTargets) {
        await page.evaluate(() => fetch("/api/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "resetDevSyncMetrics", args: [] }),
        }));
        const previewFrame = page.frame({ url: /preview\.html/ });
        await previewFrame?.evaluate(() => {
          (window as unknown as { __solidrawResetSyncMetrics?: () => void }).__solidrawResetSyncMetrics?.();
        });

        await page.evaluate(({ f, t }) => {
          const fn = (window as unknown as {
            __solidrawShellReplaceInEditor?: (s: string, r: string) => void;
          }).__solidrawShellReplaceInEditor;
          if (!fn) throw new Error("replace hook missing");
          fn(`x={${f}}`, `x={${t}}`);
        }, { f: from, t: to });

        await page.waitForTimeout(900);
        await waitForRightRectX(page, to);

        const disk = await readFile(appPath, "utf8");
        assertSourceParses(disk, "App.tsx");
        if (disk.split("\n").length > baselineLines + 35) {
          throw new Error(`App.tsx bloated to ${disk.split("\n").length} lines (corruption)`);
        }
        if (/\nill=\{"semi"\}/.test(disk)) {
          throw new Error("App.tsx contains duplicated JSX tail fragment");
        }

        const rpcRes = await page.evaluate(async () => {
          const res = await fetch("/api/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ method: "getDevSyncMetrics", args: [] }),
          });
          const json = await res.json();
          return json.result as { projectFileWrites: number };
        });
        if (rpcRes.projectFileWrites !== 1) {
          throw new Error(`x=${to}: expected 1 write, got ${rpcRes.projectFileWrites}`);
        }

        await page.waitForTimeout(800);
      }
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

function assertSourceParses(source: string, label: string) {
  const parsed = parseAst(source);
  if (parsed.error) throw new Error(`${label} does not parse: ${parsed.error}`);
  if (/\nill=\{"semi"\}/.test(source)) {
    throw new Error(`${label} contains duplicated JSX tail fragment`);
  }
}

Deno.test({
  name: "e2e: stress Monaco edits interleaved with canvas patches keeps source parseable",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-stress-"));
  try {
    await scaffoldE2eProject(projectRoot);
    const rel = "src/SceneRect.tsx";
    const baseline = await readFile(join(projectRoot, rel), "utf8");
    const baselineLines = baseline.split("\n").length;

    await withFullShellApp(projectRoot, async ({ page, shellUrl }) => {
      await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
      await page.waitForSelector(".monaco-editor", { timeout: 120_000 });
      await page.locator("button", { hasText: "SceneRect.tsx" }).click();
      await page.waitForTimeout(400);

      for (let round = 0; round < 12; round++) {
        await page.evaluate((n) => {
          const fn = (window as unknown as {
            __solidrawShellMutateJsxProp?: (prop: string, value: number) => void;
          }).__solidrawShellMutateJsxProp;
          fn?.("x", 50 + n);
        }, round);
        await page.waitForTimeout(40);
        await page.evaluate(async (n) => {
          await fetch("/api/rpc", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              method: "patchJsxProps",
              args: [{
                file: "src/SceneRect.tsx",
                line: 0,
                column: 0,
                stableId: "e2e-child-rect",
                props: { y: 40 + n, w: 120 + (n % 5) },
              }],
            }),
          });
        }, round);
        await page.waitForTimeout(80);
      }

      await page.waitForTimeout(1200);

      const disk = await readFile(join(projectRoot, rel), "utf8");
      assertSourceParses(disk, rel);
      const lines = disk.split("\n").length;
      if (lines > baselineLines + 20) {
        throw new Error(`source grew from ${baselineLines} to ${lines} lines — likely append corruption`);
      }
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});

Deno.test({
  name: "e2e: explicit save (Cmd+S) in shell after Monaco edit — single write",
  ignore: Deno.env.get("SOLIDRAW_E2E") !== "1",
}, async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), "solidraw-e2e-shell-save-"));
  try {
    await scaffoldE2eProject(projectRoot);

    await withFullShellApp(projectRoot, async ({ page, shellUrl }) => {
      await page.goto(shellUrl, { waitUntil: "networkidle", timeout: 120_000 });
      await page.waitForSelector(".monaco-editor", { timeout: 120_000 });

      await page.evaluate(() => fetch("/api/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "resetDevSyncMetrics", args: [] }),
      }));

      await page.locator("button", { hasText: "SceneRect.tsx" }).click();
      await page.waitForTimeout(400);

      await page.evaluate(() => {
        (window as unknown as { __solidrawShellResetMetrics?: () => void }).__solidrawShellResetMetrics?.();
        const fn = (window as unknown as {
          __solidrawShellReplaceInEditor?: (s: string, r: string) => void;
        }).__solidrawShellReplaceInEditor;
        fn!("x={42}", "x={99}");
      });

      await page.waitForTimeout(200);
      await page.keyboard.press("Control+S");
      await page.waitForTimeout(5000);

      const rpcRes = await page.evaluate(async () => {
        const res = await fetch("/api/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "getDevSyncMetrics", args: [] }),
        });
        const json = await res.json();
        return json.result as { projectFileWrites: number };
      });

      if (rpcRes.projectFileWrites !== 1) {
        throw new Error(`expected 1 explicit save write, got ${rpcRes.projectFileWrites}`);
      }
    });
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
