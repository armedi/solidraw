/**
 * Transport-neutral `solidraw export` engine.
 *
 * `runExportJob` is the single implementation of the export flow: validate
 * `-o`, list pages from the filesystem (no Vite), resolve the selection before
 * anything expensive exists, acquire one session from the caller, inventory
 * pages on its one tab, plan, export, write, and report. It owns no server,
 * browser, or tab: the caller owns creation and closing (a one-shot CLI
 * lifecycle today, a warm project pool in T4), and the engine only calls
 * `release()` in `finally`.
 *
 * Errors are typed for reuse: `ExportPageError` is a user/project failure that
 * retrying cannot fix, `ExportInfraError` is an environment failure a caller
 * may retry with a fresh session. Both keep the one-shot's `solidraw: ...`
 * message text.
 */
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { listExportPages } from "vite-plugin-solidraw";
import type { ExportJob } from "./export-job.js";
import {
  ExportSelectionError,
  planExport,
  resolveScope,
  type ExportElement,
  type ExportRequest,
  type ExportUnit,
  type PageInfo,
} from "./export-plan.js";
import type { ExportServerHandle } from "./export-server.js";
import { withTimeout } from "./timeout.js";

/** One already-formatted stderr chunk. */
export type ExportSink = {
  /** Write `text` to stderr as-is; the engine formats its own lines. */
  stderr(text: string): void;
  /** Called once per output file, only after it is fully written. */
  file(absolutePath: string): void;
  /** Aborting writes nothing more and makes the job resolve without error. */
  signal: AbortSignal;
};

export type BridgeImageOptions = {
  format: "png" | "svg";
  background: boolean;
  darkMode: boolean;
  padding: number;
  scale: number;
};

export type BridgeImage = { base64: string; width: number; height: number };

function prefixed(message: string): string {
  return message.startsWith("solidraw: ") ? message : `solidraw: ${message}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A user-caused failure: selection, `-o`, page load/render/settle, empty image. */
export class ExportPageError extends Error {
  constructor(message: string) {
    super(prefixed(message));
    this.name = "ExportPageError";
  }
}

/** An environment failure a caller may retry with a fresh session. */
export class ExportInfraError extends Error {
  constructor(message: string) {
    super(prefixed(message));
    this.name = "ExportInfraError";
  }
}

/** Internal: a step stopped because the job was cancelled, not because it failed. */
export class ExportAbortedError extends Error {
  constructor() {
    super("the export job was aborted");
    this.name = "ExportAbortedError";
  }
}

export interface ExportSession {
  /** Swap the tab to `page` and return the new inventory. */
  loadPage(page: PageInfo, signal: AbortSignal): Promise<ExportElement[]>;
  exportImage(keys: string[], options: BridgeImageOptions, signal: AbortSignal): Promise<BridgeImage>;
  /** True when the tab must never serve another job. */
  readonly poisoned: boolean;
}

export type AcquireSession = (
  signal: AbortSignal,
  sink: ExportSink,
) => Promise<{ session: ExportSession; release(): Promise<void> }>;

export function pageLabel(page: PageInfo): string {
  return `${page.slug} (${page.modulePath})`;
}

function progress(sink: ExportSink, message: string): void {
  sink.stderr(`solidraw: ${message}\n`);
}

/** One raw Vite/discovery line: `console.error`'s formatting is one newline. */
export function rawLine(sink: ExportSink, message: string): void {
  sink.stderr(`${message}\n`);
}

function asExportError(error: unknown): ExportPageError | ExportInfraError {
  if (error instanceof ExportPageError || error instanceof ExportInfraError) return error;
  if (error instanceof ExportSelectionError) return new ExportPageError(error.message);
  return new ExportInfraError(messageOf(error));
}

/** Fail before any expensive work when `-o` is plainly wrong. */
function validateOutput(output: string | undefined): void {
  if (output === undefined) return;
  if (existsSync(output) && !statSync(output).isDirectory()) {
    throw new ExportPageError(`--output is not a directory: ${output}`);
  }
}

/** Default: a unique, retained run directory below the job's output base. */
function outputDirectory(job: ExportJob): string {
  if (job.output === undefined) {
    const base = path.join(job.outputBase, "solidraw-export");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, "run-"));
  }
  mkdirSync(job.output, { recursive: true });
  return job.output;
}

function imageBytes(image: BridgeImage, unit: ExportUnit): Buffer {
  if (typeof image?.base64 !== "string" || !(image.width > 0) || !(image.height > 0)) {
    throw new ExportPageError(`page ${pageLabel(unit.page)}: ${unit.basename} produced an empty image`);
  }
  const bytes = Buffer.from(image.base64, "base64");
  if (bytes.length === 0) {
    throw new ExportPageError(`page ${pageLabel(unit.page)}: ${unit.basename} produced an empty image`);
  }
  return bytes;
}

/**
 * Run one step with its own deadline and the job's cancellation. The call
 * signal is aborted on either, which tells a session that its bridge queue may
 * still be occupied; the step itself rejects with the deadline's infra error
 * or with `ExportAbortedError`.
 */
async function stepWithTimeout<T>(
  timeoutMs: number,
  signal: AbortSignal,
  timeoutMessage: () => string,
  operation: (callSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new ExportAbortedError();
  const call = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onJobAbort: (() => void) | undefined;
  const timedOutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      call.abort();
      reject(new ExportAbortedError());
    }, timeoutMs);
  });
  const aborted = new Promise<never>((_, reject) => {
    onJobAbort = () => {
      call.abort();
      reject(new ExportAbortedError());
    };
    signal.addEventListener("abort", onJobAbort, { once: true });
  });
  void timedOutPromise.catch(() => undefined);
  void aborted.catch(() => undefined);
  const pending = operation(call.signal);
  void pending.catch(() => undefined);
  try {
    return await Promise.race([pending, timedOutPromise, aborted]);
  } catch (error) {
    if (timedOut) throw new ExportInfraError(timeoutMessage());
    if (signal.aborted || error instanceof ExportAbortedError) throw new ExportAbortedError();
    throw error;
  } finally {
    clearTimeout(timer);
    if (onJobAbort) signal.removeEventListener("abort", onJobAbort);
  }
}

/** The bridge installed by `vite-plugin-solidraw/src/export/bridge.ts`. */
type BridgeInventory = { elements: ExportElement[] };
type Bridge = {
  loadPage(page: string, query?: string): Promise<BridgeInventory>;
  exportImage(keys: string[], options: BridgeImageOptions): Promise<BridgeImage>;
};

declare global {
  interface Window {
    __solidrawExport?: Bridge;
  }
}

type TabSessionOptions = {
  /** Query string appended to each page module URL (T4 passes `t=<pageVersion>`). */
  query?: (page: PageInfo) => string | undefined;
};

/**
 * Bridge-reported, user-caused failures. Everything else a browser call can
 * reject with is an infra failure: a closed/crashed tab, a missing bridge, a
 * protocol error, or a context destroyed mid-call.
 */
const BRIDGE_PAGE_ERRORS = [
  "failed to load:",
  "failed to render:",
  "has no default-export component",
  "did not load within",
  "did not get their font within",
  "was not registered within",
  "did not decode within",
  "renderer batches did not settle within",
  "scene changed: element",
  "no page is loaded",
  "exportImage needs at least one element key",
];

function isBridgePageError(message: string): boolean {
  return BRIDGE_PAGE_ERRORS.some((needle) => message.includes(needle));
}

/** Resolve/reject with `promise`, or poison and abort when `signal` fires. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, onAbort: () => void): Promise<T> {
  // The caller may already have aborted, in which case no handler below is
  // attached; still observe the operation so its later rejection (a closed page
  // is the common case) is not unhandled.
  void promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(new ExportAbortedError());
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/**
 * One Playwright tab plus the export server it renders. In-place `loadPage`
 * swaps let it serve page after page; a crash, a close, any infra error, a
 * timed-out or aborted call, or a failed load makes it `poisoned` so a pool
 * never reuses it (Chromium also caches a failed module fetch per URL, and an
 * abandoned bridge call may still occupy the queue).
 *
 * Page console output is attributed to the page currently being loaded or
 * exported and routed to the sink of the job that owns the tab right now.
 */
export class TabSession implements ExportSession {
  readonly #page: Page;
  readonly #server: ExportServerHandle;
  readonly #query: ((page: PageInfo) => string | undefined) | undefined;
  #sink: ExportSink | null = null;
  #current: PageInfo | null = null;
  #poisoned = false;

  constructor(page: Page, server: ExportServerHandle, options: TabSessionOptions = {}) {
    this.#page = page;
    this.#server = server;
    this.#query = options.query;
    page.on("console", (message) => {
      if (message.type() !== "error" || !this.#current) return;
      this.#report(`page ${pageLabel(this.#current)} console error: ${message.text()}`);
    });
    page.on("pageerror", (error: Error) => {
      if (!this.#current) return;
      this.#report(`page ${pageLabel(this.#current)} error: ${error.message}`);
    });
    page.on("crash", () => {
      this.#poison();
      if (this.#current) this.#report(`page ${pageLabel(this.#current)} crashed`);
    });
    page.on("close", () => this.#poison());
  }

  get poisoned(): boolean {
    return this.#poisoned;
  }

  /** The job that owns this tab right now; a pool rebinds it per job. */
  useSink(sink: ExportSink | null): void {
    this.#sink = sink;
  }

  #poison(): void {
    this.#poisoned = true;
  }

  #report(message: string): void {
    this.#sink?.stderr(`solidraw: ${message}\n`);
  }

  /** Open the bare export surface: an empty editor ready for `loadPage`. */
  async open(signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (this.#poisoned) throw new ExportInfraError("the export tab is no longer usable");
    const load = async () => {
      await this.#page.goto(`${this.#server.url}/__solidraw/export`, { waitUntil: "load", timeout: timeoutMs });
      await this.#page.waitForFunction(() => window.__solidrawExport !== undefined, undefined, {
        timeout: timeoutMs,
        polling: 50,
      });
    };
    try {
      await raceAbort(load(), signal, () => this.#poison());
    } catch (error) {
      this.#poison();
      if (error instanceof ExportAbortedError) throw error;
      throw new ExportInfraError(`the export tab did not load: ${messageOf(error)}`);
    }
  }

  async loadPage(page: PageInfo, signal: AbortSignal): Promise<ExportElement[]> {
    this.#current = page;
    const query = this.#query?.(page);
    return this.#browserCall(true, signal, async () => {
      const inventory = await this.#page.evaluate(
        (input: { page: string; query: string | undefined }) => {
          const bridge = window.__solidrawExport;
          if (!bridge) throw new Error("the export bridge is not available");
          return bridge.loadPage(input.page, input.query);
        },
        { page: page.modulePath, query },
      );
      return inventory.elements;
    });
  }

  async exportImage(keys: string[], options: BridgeImageOptions, signal: AbortSignal): Promise<BridgeImage> {
    return this.#browserCall(false, signal, () =>
      this.#page.evaluate(
        (input: { keys: string[]; options: BridgeImageOptions }) => {
          const bridge = window.__solidrawExport;
          if (!bridge) throw new Error("the export bridge is not available");
          return bridge.exportImage(input.keys, input.options);
        },
        { keys, options },
      ),
    );
  }

  async close(): Promise<void> {
    this.#poisoned = true;
    this.#sink = null;
    await withTimeout(this.#page.close(), 2000, "the export tab did not close").catch(() => undefined);
  }

  async #browserCall<T>(poisonOnFailure: boolean, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (this.#poisoned) throw new ExportInfraError("the export tab is no longer usable");
    const label = this.#current ? pageLabel(this.#current) : "?";
    let value: T;
    try {
      value = await raceAbort(run(), signal, () => this.#poison());
    } catch (error) {
      if (error instanceof ExportAbortedError) throw error;
      const message = messageOf(error);
      if (!this.#poisoned && isBridgePageError(message)) {
        if (poisonOnFailure) this.#poison();
        throw new ExportPageError(`page ${label}: ${message}`);
      }
      this.#poison();
      throw new ExportInfraError(`page ${label}: ${message}`);
    }
    if (signal.aborted) {
      this.#poison();
      throw new ExportAbortedError();
    }
    return value;
  }
}

/**
 * Run one export job to completion against a caller-provided session. Resolves
 * without error when the job's signal aborts; throws a typed error otherwise.
 */
export async function runExportJob(job: ExportJob, sink: ExportSink, acquire: AcquireSession): Promise<void> {
  const signal = sink.signal;
  const request: ExportRequest = {
    pages: job.pages,
    elements: job.elements,
    split: job.split,
    name: job.name,
  };
  let release: (() => Promise<void>) | null = null;

  try {
    if (signal.aborted) return;
    validateOutput(job.output);

    let pages: PageInfo[];
    try {
      pages = listExportPages(job.root, (message) => rawLine(sink, message)).map((page, index) => ({
        index,
        name: page.name,
        slug: page.slug,
        modulePath: page.modulePath,
      }));
    } catch (error) {
      throw new ExportPageError(messageOf(error));
    }

    // Selection errors leave stdout and the output directory empty, and happen
    // before the caller creates a server or a browser.
    const scope = resolveScope(pages, request);
    if (signal.aborted) return;

    const acquired = await acquire(signal, sink);
    release = acquired.release;
    const session = acquired.session;
    if (signal.aborted) return;

    const loadTimeout = (page: PageInfo) => () =>
      `page ${pageLabel(page)}: page ${pageLabel(page)} did not become ready within ${job.timeoutMs}ms`;
    const inventories = new Map<string, ExportElement[]>();
    for (const page of scope.load) {
      if (signal.aborted) return;
      const elements = await stepWithTimeout(job.timeoutMs, signal, loadTimeout(page), (callSignal) =>
        session.loadPage(page, callSignal),
      );
      inventories.set(page.modulePath, elements);
      progress(sink, `page ${pageLabel(page)} ready (${elements.length} elements)`);
    }
    if (signal.aborted) return;

    // Every page is loaded and inventoried before the first byte is written.
    const units = planExport(scope, inventories, request);
    if (signal.aborted) return;

    const outDir = outputDirectory(job);
    progress(sink, `exporting ${units.length} image${units.length === 1 ? "" : "s"} to ${outDir}`);

    const options: BridgeImageOptions = {
      format: job.format,
      background: !job.transparent,
      darkMode: job.dark,
      padding: job.padding,
      scale: job.scale,
    };
    // The inventory pass leaves the tab on the last loaded page; a single-page
    // job therefore never re-loads.
    let loaded: PageInfo | null = scope.load[scope.load.length - 1] ?? null;
    for (const unit of units) {
      if (signal.aborted) return;
      if (!loaded || loaded.modulePath !== unit.page.modulePath) {
        const elements = await stepWithTimeout(job.timeoutMs, signal, loadTimeout(unit.page), (callSignal) =>
          session.loadPage(unit.page, callSignal),
        );
        loaded = unit.page;
        const present = new Set(elements.map((element) => element.key));
        for (const key of unit.keys) {
          if (!present.has(key)) {
            throw new ExportPageError(
              `page ${pageLabel(unit.page)}: scene changed: element ${key} is no longer on page ${unit.page.modulePath}`,
            );
          }
        }
      }
      const image = await stepWithTimeout(
        job.timeoutMs,
        signal,
        () => `page ${pageLabel(unit.page)}: export of ${unit.basename} on page ${pageLabel(unit.page)} timed out after ${job.timeoutMs}ms`,
        (callSignal) => session.exportImage(unit.keys, options, callSignal),
      );
      if (signal.aborted) return;
      const bytes = imageBytes(image, unit);
      const absolute = path.resolve(outDir, `${unit.basename}.${job.format}`);
      if (signal.aborted) return;
      writeFileSync(absolute, bytes);
      if (signal.aborted) return;
      sink.file(absolute);
      progress(sink, `wrote ${path.basename(absolute)} (${image.width}x${image.height})`);
    }
  } catch (error) {
    if (signal.aborted || error instanceof ExportAbortedError) return;
    throw asExportError(error);
  } finally {
    if (release) {
      // The caller owns closing; a failed release must not hide the job result.
      try {
        await release();
      } catch {
        /* best effort */
      }
    }
  }
}
