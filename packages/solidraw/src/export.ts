/**
 * `solidraw export` — one-shot image export through the plugin's export
 * surface and the browser bridge in `window.__solidrawExport`.
 *
 * Flow: export-mode Vite server -> listPages -> resolveScope (selection errors
 * exit before a browser exists) -> one tab per load-set page -> ready() ->
 * planExport -> exportImage per unit -> write and print each absolute path.
 *
 * One lifecycle owner closes the tabs, the browser (with a process kill as the
 * fallback) and the server on success, failure, and SIGINT/SIGTERM.
 */
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConsoleMessage, Page } from "playwright-core";
import type { ExportArgs } from "./args.js";
import { startExportServer } from "./export-server.js";
import {
  planExport,
  resolveScope,
  type ExportElement,
  type ExportRequest,
  type ExportUnit,
  type PageInfo,
} from "./export-plan.js";
import { onShutdown, signalReceived } from "./signals.js";
import { withTimeout } from "./timeout.js";

/** The bridge contract implemented in `vite-plugin-solidraw/src/export/bridge.ts`. */
type BridgeElement = ExportElement;
type BridgeInventory = { elements: BridgeElement[] };
type BridgeImageOptions = {
  format: "png" | "svg";
  background: boolean;
  darkMode: boolean;
  padding: number;
  scale: number;
};
type BridgeImage = { base64: string; width: number; height: number };
type Bridge = {
  ready(): Promise<BridgeInventory>;
  exportImage(keys: string[], options: BridgeImageOptions): Promise<BridgeImage>;
};

declare global {
  interface Window {
    /** Installed by the export page once the tldraw editor has mounted. */
    __solidrawExport?: Bridge;
  }
}

const DEFAULT_PAGE_TIMEOUT_MS = 60_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function progress(message: string): void {
  console.error(`solidraw: ${message}`);
}

function exportTimeoutMs(): number {
  const raw = process.env.SOLIDRAW_EXPORT_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_PAGE_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`solidraw: SOLIDRAW_EXPORT_TIMEOUT_MS must be a positive number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Owns every resource whose creation may still be in flight when a signal
 * arrives. `releaseAll()` waits for that creation to finish, so a browser
 * whose launch completes after cleanup began is adopted and closed instead of
 * being orphaned.
 */
class Lifecycle {
  #pending = new Set<Promise<unknown>>();
  #releases: Array<() => Promise<void>> = [];
  #done: Promise<void> | null = null;

  /** Acquire a resource and take ownership of its `close()` as soon as it exists. */
  async own<T extends { close(): Promise<void> }>(creating: Promise<T>): Promise<T> {
    const tracked = (async () => {
      const resource = await creating;
      this.#releases.push(() => resource.close());
      return resource;
    })();
    this.#pending.add(tracked);
    try {
      return await tracked;
    } finally {
      this.#pending.delete(tracked);
    }
  }

  /**
   * Close in reverse acquisition order. Idempotent and safe to call from a
   * signal handler: waiting for pending acquisitions means a browser whose
   * launch finishes after cleanup started is adopted and closed before exit.
   */
  releaseAll(): Promise<void> {
    this.#done ??= (async () => {
      while (this.#pending.size > 0) {
        await Promise.allSettled([...this.#pending]);
      }
      for (const release of this.#releases.reverse()) {
        try {
          await release();
        } catch (error) {
          progress(`cleanup warning: ${messageOf(error)}`);
        }
      }
      this.#releases = [];
    })();
    return this.#done;
  }
}

type ListPagesBody = {
  ok?: boolean;
  pages?: Array<{ name: string; slug: string; modulePath: string }>;
  error?: string;
};

async function listProjectPages(serverUrl: string): Promise<PageInfo[]> {
  let response: Response;
  try {
    response = await fetch(`${serverUrl}/__solidraw/api/listPages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
  } catch (error) {
    throw new Error(`solidraw: could not reach the export server: ${messageOf(error)}`);
  }
  if (!response.ok) throw new Error(`solidraw: could not list project pages (HTTP ${response.status})`);
  const body = (await response.json()) as ListPagesBody;
  if (!body.ok || !Array.isArray(body.pages)) {
    throw new Error(`solidraw: could not list project pages: ${body.error ?? "unknown error"}`);
  }
  return body.pages.map((page, index) => ({
    index,
    name: page.name,
    slug: page.slug,
    modulePath: page.modulePath,
  }));
}

/** Fail before any expensive work when `-o` is plainly wrong. */
function validateOutputOption(output: string | undefined): void {
  if (output === undefined) return;
  const dir = path.resolve(output);
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new Error(`solidraw: --output is not a directory: ${dir}`);
  }
}

/** Default: a unique, retained run directory below the OS temp directory. */
function outputDirectory(output: string | undefined): string {
  if (output === undefined) {
    const base = path.join(tmpdir(), "solidraw-export");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, "run-"));
  }
  const dir = path.resolve(output);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function exportPageUrl(serverUrl: string, modulePath: string): string {
  return `${serverUrl}/__solidraw/export?page=${encodeURIComponent(modulePath)}`;
}

function pageLabel(page: PageInfo): string {
  return `${page.slug} (${page.modulePath})`;
}

function attachPageLogs(tab: Page, page: PageInfo): void {
  tab.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error") progress(`page ${pageLabel(page)} console error: ${message.text()}`);
  });
  tab.on("pageerror", (error: Error) => {
    progress(`page ${pageLabel(page)} error: ${error.message}`);
  });
  tab.on("crash", () => {
    progress(`page ${pageLabel(page)} crashed`);
  });
}

async function readInventory(tab: Page, serverUrl: string, page: PageInfo, timeoutMs: number): Promise<BridgeInventory> {
  const load = async () => {
    await tab.goto(exportPageUrl(serverUrl, page.modulePath), { waitUntil: "load", timeout: timeoutMs });
    await tab.waitForFunction(() => window.__solidrawExport !== undefined, undefined, {
      timeout: timeoutMs,
      polling: 50,
    });
    return tab.evaluate(() => {
      const bridge = window.__solidrawExport;
      if (!bridge) throw new Error("the export bridge is not available");
      return bridge.ready();
    });
  };
  try {
    return await withTimeout(load(), timeoutMs, `page ${pageLabel(page)} did not become ready within ${timeoutMs}ms`);
  } catch (error) {
    throw new Error(`solidraw: page ${pageLabel(page)}: ${messageOf(error)}`);
  }
}

async function exportUnit(
  tab: Page,
  unit: ExportUnit,
  args: ExportArgs,
  timeoutMs: number,
): Promise<BridgeImage> {
  const options: BridgeImageOptions = {
    format: args.format,
    background: !args.transparent,
    darkMode: args.dark,
    padding: args.padding,
    scale: args.scale,
  };
  const call = tab.evaluate(
    (input: { keys: string[]; options: BridgeImageOptions }) => {
      const bridge = window.__solidrawExport;
      if (!bridge) throw new Error("the export bridge is not available");
      return bridge.exportImage(input.keys, input.options);
    },
    { keys: unit.keys, options },
  );
  try {
    return await withTimeout(
      call,
      timeoutMs,
      `export of ${unit.basename} on page ${pageLabel(unit.page)} timed out after ${timeoutMs}ms`,
    );
  } catch (error) {
    throw new Error(`solidraw: page ${pageLabel(unit.page)}: ${messageOf(error)}`);
  }
}

function writeImage(outDir: string, unit: ExportUnit, format: "png" | "svg", image: BridgeImage): void {
  if (typeof image?.base64 !== "string" || !(image.width > 0) || !(image.height > 0)) {
    throw new Error(`solidraw: page ${pageLabel(unit.page)}: ${unit.basename} produced an empty image`);
  }
  const bytes = Buffer.from(image.base64, "base64");
  if (bytes.length === 0) {
    throw new Error(`solidraw: page ${pageLabel(unit.page)}: ${unit.basename} produced an empty image`);
  }
  const absolute = path.resolve(outDir, `${unit.basename}.${format}`);
  writeFileSync(absolute, bytes);
  // Synchronous: a later failure must not truncate paths already reported.
  writeSync(1, `${absolute}\n`);
  progress(`wrote ${path.basename(absolute)} (${image.width}x${image.height})`);
}

export async function runExport(args: ExportArgs): Promise<void> {
  const lifecycle = new Lifecycle();
  // The process-wide signal handlers are already installed and stay installed;
  // subscribing here lets a signal wait for whatever this run acquired.
  const removeShutdown = onShutdown(() => lifecycle.releaseAll());

  try {
    const root = path.resolve(args.dir);
    const timeoutMs = exportTimeoutMs();
    const request: ExportRequest = {
      pages: args.pages,
      elements: args.elements,
      split: args.split,
      name: args.name,
    };

    validateOutputOption(args.output);

    const server = await lifecycle.own(startExportServer(root));
    if (signalReceived() !== null) return;

    const pages = await listProjectPages(server.url);
    // Page-level selection errors leave stdout and the output directory empty,
    // and they happen before any browser is launched.
    const scope = resolveScope(pages, request);
    if (signalReceived() !== null) return;

    const { launchExportBrowser } = await import("./browser.js");
    const browser = await lifecycle.own(launchExportBrowser());
    if (signalReceived() !== null) return;

    const inventories = new Map<string, ExportElement[]>();
    const tabs = new Map<string, Page>();
    for (const page of scope.load) {
      if (signalReceived() !== null) return;
      const tab = await browser.context.newPage();
      tabs.set(page.modulePath, tab);
      attachPageLogs(tab, page);
      const inventory = await readInventory(tab, server.url, page, timeoutMs);
      inventories.set(page.modulePath, inventory.elements);
      progress(`page ${pageLabel(page)} ready (${inventory.elements.length} elements)`);
    }
    if (signalReceived() !== null) return;

    // Every page is loaded and inventoried before the first byte is written.
    const units = planExport(scope, inventories, request);
    const outDir = outputDirectory(args.output);
    progress(`exporting ${units.length} image${units.length === 1 ? "" : "s"} to ${outDir}`);

    for (const unit of units) {
      if (signalReceived() !== null) return;
      const tab = tabs.get(unit.page.modulePath);
      if (!tab) throw new Error(`solidraw: page ${pageLabel(unit.page)} was not loaded`);
      const image = await exportUnit(tab, unit, args, timeoutMs);
      writeImage(outDir, unit, args.format, image);
    }
  } catch (error) {
    // A signalled run exits from the handler with 130/143, not 1.
    if (signalReceived() !== null) return;
    const message = messageOf(error);
    throw new Error(message.startsWith("solidraw: ") ? message : `solidraw: ${message}`);
  } finally {
    removeShutdown();
    await lifecycle.releaseAll();
  }
}
