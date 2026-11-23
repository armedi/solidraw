/**
 * Warm export pool: one shared Chromium and a small LRU set of warm projects.
 *
 * The transport-neutral engine (`runExportJob`) owns the export flow; this
 * module owns resources and scheduling:
 *
 * - one headless Chromium, launched lazily and single-flight, kept until
 *   `close()` (a daemon records its PID so a forced stop can kill the tree);
 * - at most `maxProjects` warm projects, each one export server
 *   (`cacheVariant: "daemon"`) plus one warm tab on `/__solidraw/export`,
 *   keyed by the project root's realpath;
 * - per-project serialization (arrival order, aborted waiters removed) while
 *   different projects run concurrently;
 * - freshness: `refresh()` before every job, tab/server replacement when
 *   anything the tab cannot safely absorb changed, and a per-load
 *   `t=<pageVersion>` query;
 * - one retry of a job that failed with `ExportInfraError` before writing any
 *   file, on a fresh tab (and server when the failure came from it).
 *
 * Memory discipline is explicit: the LRU cap bounds open servers/tabs, idle
 * projects are closed after a timeout, and those timers are `unref`ed so they
 * never keep a process alive on their own.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import type { Page } from "playwright-core";
import { launchExportBrowser, type ExportBrowser } from "./browser.js";
import {
  ExportAbortedError,
  ExportInfraError,
  pageLabel,
  rawLine,
  runExportJob,
  TabSession,
  type BridgeImage,
  type BridgeImageOptions,
  type ExportSession,
  type ExportSink,
} from "./export-engine.js";
import type { ExportJob } from "./export-job.js";
import type { ExportElement, PageInfo } from "./export-plan.js";
import { startExportServer, type ExportRefreshResult, type ExportServerHandle } from "./export-server.js";
import { withTimeout } from "./timeout.js";

export type ExportPoolOptions = {
  /** Warm projects kept at once. Default 2. */
  maxProjects?: number;
  /** Close a project idle for this long. Default 10 minutes. */
  idleTimeoutMs?: number;
  /**
   * Observability seam: called with each new tab before it is opened and
   * awaited, so a test can close a tab to exercise the infra retry path.
   */
  onTabOpened?: (page: Page) => void | Promise<void>;
};

export type ExportPoolProjectStatus = {
  /** The project root's realpath: the pool's key. */
  root: string;
  /** A job currently owns the project's tab. */
  busy: boolean;
  /** Jobs waiting for this project's turn. */
  queued: number;
  /** Last time the project was entered or left, epoch milliseconds. */
  lastUsed: number;
  /** Page loads served by the current tab (reset when the tab is replaced). */
  loads: number;
  /** Export servers started for this project, including replacements. */
  serverStarts: number;
  /** Tabs opened for this project, including replacements. */
  tabStarts: number;
  /** The current export server's port, or null while none is running. */
  serverPort: number | null;
};

export type ExportPoolStatus = {
  /** The shared Chromium's PID, or null before launch and after close. */
  browserPid: number | null;
  projects: ExportPoolProjectStatus[];
};

const DEFAULT_MAX_PROJECTS = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TAB_LOADS = 100;
const MAX_TAB_AGE_MS = 30 * 60 * 1000;
const CACHE_VARIANT = "daemon";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The pool key: symlinks and `..` must not create two warm projects for one root. */
function projectKey(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/** Vite's marker for a dep optimizer cache the page was built against. */
function isOutdatedDepsError(message: string): boolean {
  return /outdated optimi[sz]ed dep/i.test(message) || /\b504\b/.test(message);
}

/**
 * When the browser dies, Playwright prefixes the reason with the cleanup
 * operations that were pending, e.g.
 * `browserContext.newPage: page.close: page.evaluate: Browser closed`.
 * Users should see the reason, not the call chain.
 */
export function readableBrowserError(error: unknown): string {
  const operation =
    /^(?:browserContext\.(?:newPage|newContext)|browser\.(?:newContext|newPage)|context\.(?:newPage|close)|page\.(?:close|evaluate|goto|waitForFunction|reload)):\s*/;
  let message = messageOf(error);
  for (;;) {
    const stripped = message.replace(operation, "");
    if (stripped === message) break;
    message = stripped;
  }
  const cleaned = message.trim();
  return cleaned === "" ? "the browser is closed" : cleaned;
}

/**
 * Browser-level closure evidence. A page/tab close reports "Target page,
 * context or browser has been closed"; Playwright's reason for the browser
 * itself being gone is the shorter "Browser closed". A tab crash must never
 * recycle the shared browser, so only the specific form counts here (process
 * exit and `isConnected()` add the remaining evidence).
 */
function isBrowserClosedError(message: string): boolean {
  return /\bBrowser closed\b/.test(message) || /\bbrowser process (?:has )?exited\b/i.test(message);
}

/** Abort `signal` when either input aborts; `dispose()` removes the listeners. */
function linkSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => undefined };
  }
  const abort = () => controller.abort();
  a.addEventListener("abort", abort, { once: true });
  b.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", abort);
      b.removeEventListener("abort", abort);
    },
  };
}

type Waiter = {
  signal: AbortSignal;
  settled: boolean;
  resolve(): void;
  reject(error: unknown): void;
  onAbort(): void;
};

type ProjectEntry = {
  root: string;
  server: ExportServerHandle | null;
  session: TabSession | null;
  /** The sink of the job that owns the project right now, or null when idle. */
  currentSink: ExportSink | null;
  tabOpenedAt: number;
  tabDepsHash: string | null;
  /** Browser generation the current tab was opened under. */
  tabGeneration: number;
  loads: number;
  serverStarts: number;
  tabStarts: number;
  busy: boolean;
  /**
   * Jobs admitted under the admission lock but not yet placed in the turn
   * (owner or queue). Eviction must never pick a reserved entry: its job is
   * about to use it, and removing it would orphan any resources it starts.
   */
  reserved: number;
  queue: Waiter[];
  lastUsed: number;
  idleTimer: NodeJS.Timeout | null;
};

/** State shared by the attempts of one `run` call. */
type RunState = {
  entry: ProjectEntry | null;
  entered: boolean;
  /** The last infra failure implicated the export server (optimizer, start). */
  serverSuspect: boolean;
  /** The last infra failure came from the shared browser, not just a tab. */
  browserSuspect: boolean;
  /** Browser generation this attempt used; a newer one must not be discarded. */
  browserGeneration: number;
};

/**
 * A session wrapper around the warm tab. It counts page loads for tab
 * retirement and turns an optimized-deps change during a job into an infra
 * error, which is what the retry policy needs.
 */
class WarmSession implements ExportSession {
  readonly #entry: ProjectEntry;
  readonly #state: RunState;

  constructor(entry: ProjectEntry, state: RunState) {
    this.#entry = entry;
    this.#state = state;
  }

  get poisoned(): boolean {
    return this.#entry.session?.poisoned ?? true;
  }

  async loadPage(page: PageInfo, signal: AbortSignal): Promise<ExportElement[]> {
    const session = this.#entry.session;
    if (!session) throw new ExportInfraError("the export tab is no longer available");
    const server = this.#entry.server;
    const before = server?.depsHash() ?? null;
    try {
      const elements = await session.loadPage(page, signal);
      const after = server?.depsHash() ?? null;
      if (before !== after) {
        this.#state.serverSuspect = true;
        throw new ExportInfraError(
          `page ${pageLabel(page)}: optimized dependencies changed during the export`,
        );
      }
      this.#entry.loads += 1;
      return elements;
    } catch (error) {
      if (error instanceof ExportAbortedError) throw error;
      const message = messageOf(error);
      if (isOutdatedDepsError(message)) {
        this.#state.serverSuspect = true;
        throw new ExportInfraError(`page ${pageLabel(page)}: ${message}`);
      }
      throw error;
    }
  }

  exportImage(keys: string[], options: BridgeImageOptions, signal: AbortSignal): Promise<BridgeImage> {
    const session = this.#entry.session;
    if (!session) return Promise.reject(new ExportInfraError("the export tab is no longer available"));
    return session.exportImage(keys, options, signal);
  }
}

export class ExportPool {
  readonly #maxProjects: number;
  readonly #idleTimeoutMs: number;
  readonly #options: ExportPoolOptions;
  readonly #projects = new Map<string, ProjectEntry>();
  readonly #jobs = new Set<Promise<void>>();
  readonly #controllers = new Set<AbortController>();
  readonly #idleWaiters = new Set<() => void>();
  #admissionTail: Promise<void> = Promise.resolve();
  #browser: ExportBrowser | null = null;
  #browserPromise: Promise<ExportBrowser> | null = null;
  #browserPid: number | null = null;
  /** Bumped whenever the shared browser is forgotten; retires every open tab. */
  #browserGeneration = 0;
  /** Browser wrappers still closing; drained before a relaunch and on close. */
  readonly #browserCloses = new Set<Promise<void>>();
  #closing = false;
  #closePromise: Promise<void> | null = null;

  constructor(options: ExportPoolOptions = {}) {
    const maxProjects = options.maxProjects ?? DEFAULT_MAX_PROJECTS;
    if (!Number.isInteger(maxProjects) || maxProjects < 1) {
      throw new RangeError(`maxProjects must be a positive integer, got ${String(options.maxProjects)}`);
    }
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError(`idleTimeoutMs must be a non-negative number, got ${String(options.idleTimeoutMs)}`);
    }
    this.#maxProjects = maxProjects;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#options = options;
  }

  /**
   * Run one export job against the warm pool. Semantics and error types are
   * `runExportJob`'s: a page failure stays an `ExportPageError`, an environment
   * failure is an `ExportInfraError`, and an aborted job resolves.
   */
  run(job: ExportJob, sink: ExportSink): Promise<void> {
    if (this.#closing) {
      return Promise.reject(new ExportInfraError("the export pool is closed"));
    }
    const promise = this.#run(job, sink);
    this.#jobs.add(promise);
    void promise.then(
      () => this.#jobs.delete(promise),
      () => this.#jobs.delete(promise),
    );
    return promise;
  }

  /**
   * Stop accepting jobs, abort in-flight ones, drop queued ones, and close
   * every tab, export server, and the shared Chromium. Idempotent; resolves
   * only once all of them are gone.
   */
  close(): Promise<void> {
    this.#closePromise ??= this.#drain();
    return this.#closePromise;
  }

  status(): ExportPoolStatus {
    return {
      browserPid: this.#browserPid,
      projects: [...this.#projects.values()].map((entry) => ({
        root: entry.root,
        busy: entry.busy,
        queued: entry.queue.length,
        lastUsed: entry.lastUsed,
        loads: entry.loads,
        serverStarts: entry.serverStarts,
        tabStarts: entry.tabStarts,
        serverPort: entry.server?.port ?? null,
      })),
    };
  }

  async #run(job: ExportJob, sink: ExportSink): Promise<void> {
    const controller = new AbortController();
    this.#controllers.add(controller);
    const linked = linkSignals(sink.signal, controller.signal);
    const state: RunState = {
      entry: null,
      entered: false,
      serverSuspect: false,
      browserSuspect: false,
      browserGeneration: 0,
    };
    let filesWritten = 0;
    let retried = false;
    try {
      for (;;) {
        const attemptSink: ExportSink = {
          stderr: (text) => sink.stderr(text),
          file: (absolute) => {
            filesWritten += 1;
            sink.file(absolute);
          },
          signal: linked.signal,
        };
        try {
          await runExportJob(job, attemptSink, this.#acquire(job, state));
          return;
        } catch (error) {
          if (linked.signal.aborted || error instanceof ExportAbortedError) return;
          if (error instanceof ExportInfraError) {
            // Process exit and the browser's own close reason are browser-level
            // evidence; a tab-only failure leaves the shared browser alone.
            // Evidence about a generation that was already replaced must not
            // take down the healthy successor another project just launched.
            const sameBrowser = state.browserGeneration === this.#browserGeneration;
            const candidate = this.#browser;
            let browserLevel =
              (state.browserSuspect && sameBrowser) ||
              this.#browserIsDead() ||
              (sameBrowser && isBrowserClosedError(error.message));
            // `isConnected()` and the exit code can lag a killed process; an
            // ambiguous "target/context closed" reason is settled by asking
            // the browser itself. A tab-only crash answers normally.
            if (!browserLevel && sameBrowser && candidate) {
              browserLevel = !(await this.#browserResponds(candidate));
            }
            state.browserSuspect = false;
            // Forget and close it before the retry: the next attempt must
            // launch a fresh browser, even if `isConnected()` still answers.
            if (browserLevel) await this.#discardBrowser();
          }
          if (!(error instanceof ExportInfraError) || retried || filesWritten > 0) throw error;
          retried = true;
          if (state.entry) await this.#discardAfterFailure(state.entry, state.serverSuspect);
          state.serverSuspect = false;
        }
      }
    } catch (error) {
      if (linked.signal.aborted || error instanceof ExportAbortedError) return;
      throw error;
    } finally {
      this.#controllers.delete(controller);
      linked.dispose();
      const entry = state.entry;
      if (entry) {
        entry.currentSink = null;
        entry.session?.useSink(null);
        if (state.entered) this.#leave(entry);
        else {
          this.#releaseReservation(entry);
          await this.#abandon(entry);
        }
      }
    }
  }

  #acquire(job: ExportJob, state: RunState) {
    return async (signal: AbortSignal, jobSink: ExportSink) => {
      let entry = state.entry;
      if (!entry) {
        entry = await this.#admit(job.root, signal);
        state.entry = entry;
        await this.#enter(entry, signal);
        state.entered = true;
      }
      entry.currentSink = jobSink;
      // A reused warm tab still points at the sink of the job that opened it;
      // rebind it for every owner so page console/error lines are never
      // misattributed to a finished job.
      entry.session?.useSink(jobSink);
      await this.#prepare(entry, job, signal, state);
      const current = entry;
      return {
        session: new WarmSession(current, state) as ExportSession,
        release: async () => {
          if (current.currentSink === jobSink) current.currentSink = null;
          current.session?.useSink(null);
        },
      };
    };
  }

  /**
   * Wait for an idle project slot, then create the entry; aborts leave the
   * queue. The returned entry is *reserved* in the same critical section that
   * created or found it, so a concurrent admission can never treat it as idle
   * before its job has taken the turn.
   */
  async #admit(root: string, signal: AbortSignal): Promise<ProjectEntry> {
    const key = projectKey(root);
    for (;;) {
      if (this.#closing || signal.aborted) throw new ExportAbortedError();
      const outcome = await this.#withAdmission(
        async (): Promise<ProjectEntry | "wait" | "cancel"> => {
          if (this.#closing || signal.aborted) return "cancel";
          const existing = this.#projects.get(key);
          if (existing) {
            existing.reserved += 1;
            return existing;
          }
          if (this.#projects.size < this.#maxProjects) {
            const entry = this.#createEntry(key);
            entry.reserved += 1;
            return entry;
          }
          const idle = this.#leastRecentlyUsedIdle();
          if (!idle) return "wait";
          // Dispose while the entry is still in `#projects` (a resource is
          // never untracked), then admit the replacement before creating it.
          await this.#disposeEntry(idle);
          this.#projects.delete(idle.root);
          const entry = this.#createEntry(key);
          entry.reserved += 1;
          return entry;
        },
      );
      if (outcome === "cancel") throw new ExportAbortedError();
      if (outcome !== "wait") return outcome;
      await this.#waitForIdle(signal);
    }
  }

  #createEntry(root: string): ProjectEntry {
    const entry: ProjectEntry = {
      root,
      server: null,
      session: null,
      currentSink: null,
      tabOpenedAt: 0,
      tabDepsHash: null,
      tabGeneration: 0,
      loads: 0,
      serverStarts: 0,
      tabStarts: 0,
      busy: false,
      reserved: 0,
      queue: [],
      lastUsed: Date.now(),
      idleTimer: null,
    };
    this.#projects.set(root, entry);
    return entry;
  }

  #leastRecentlyUsedIdle(): ProjectEntry | null {
    let found: ProjectEntry | null = null;
    for (const entry of this.#projects.values()) {
      if (entry.busy || entry.reserved > 0 || entry.queue.length > 0) continue;
      if (!found || entry.lastUsed < found.lastUsed) found = entry;
    }
    return found;
  }

  #releaseReservation(entry: ProjectEntry): void {
    entry.reserved = Math.max(0, entry.reserved - 1);
  }

  /** FIFO per project: the turn stays held across attempts until `#leave`. */
  #enter(entry: ProjectEntry, signal: AbortSignal): Promise<void> {
    if (this.#closing || signal.aborted) return Promise.reject(new ExportAbortedError());
    // The reservation ends in the same synchronous step that takes the owner
    // turn or joins the queue, so the entry is never briefly unprotected.
    this.#releaseReservation(entry);
    if (!entry.busy) {
      entry.busy = true;
      entry.lastUsed = Date.now();
      this.#clearIdleTimer(entry);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        settled: false,
        resolve,
        reject,
        onAbort: () => undefined,
      };
      const remove = () => {
        const index = entry.queue.indexOf(waiter);
        if (index !== -1) entry.queue.splice(index, 1);
        signal.removeEventListener("abort", waiter.onAbort);
      };
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        remove();
        reject(new ExportAbortedError());
      };
      entry.queue.push(waiter);
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      if (signal.aborted) waiter.onAbort();
    });
  }

  #leave(entry: ProjectEntry): void {
    entry.lastUsed = Date.now();
    const next = entry.queue.shift();
    if (next) {
      next.settled = true;
      next.signal.removeEventListener("abort", next.onAbort);
      // `busy` stays true: the turn passes straight to the next job.
      next.resolve();
      return;
    }
    entry.busy = false;
    this.#scheduleIdleTimer(entry);
    this.#notifyIdle();
  }

  /** Drop an admitted entry that never ran (the job was cancelled first). */
  async #abandon(entry: ProjectEntry): Promise<void> {
    await this.#withAdmission(async () => {
      if (this.#projects.get(entry.root) !== entry) return;
      if (entry.busy || entry.reserved > 0 || entry.queue.length > 0) return;
      if (entry.server || entry.session) return;
      this.#projects.delete(entry.root);
    });
  }

  /** Freshness, restart, tab retirement, then the tab itself. Runs per job. */
  async #prepare(entry: ProjectEntry, job: ExportJob, signal: AbortSignal, state: RunState): Promise<void> {
    if (this.#closing || signal.aborted) throw new ExportAbortedError();

    // A warm tab on a dead browser is unusable before its close event lands;
    // recycle the browser now so the tab-replacement check sees the new
    // generation.
    if (entry.session && this.#browserIsDead()) await this.#discardBrowser();
    state.browserGeneration = this.#browserGeneration;

    if (entry.server) {
      let refreshed: ExportRefreshResult;
      try {
        refreshed = entry.server.refresh();
      } catch (error) {
        state.serverSuspect = true;
        throw new ExportInfraError(`could not refresh the export server for ${entry.root}: ${messageOf(error)}`);
      }
      if (refreshed.restartRequired) {
        await this.#closeTab(entry);
        await this.#closeServer(entry);
      }
    }
    if (!entry.server) entry.server = await this.#startServer(entry, state);
    const server = entry.server;

    if (entry.session && this.#tabNeedsReplacement(entry, server)) {
      await this.#closeTab(entry);
    }
    if (entry.session) return;

    const browser = await this.#ensureBrowser(signal);
    state.browserGeneration = this.#browserGeneration;
    if (this.#closing || signal.aborted) throw new ExportAbortedError();
    let page: Page;
    try {
      page = await browser.context.newPage();
    } catch (error) {
      // A shared-context failure is browser-level evidence: a dead/dying
      // browser must never be handed to the retry.
      state.browserSuspect = true;
      throw new ExportInfraError(`the export tab did not open: ${readableBrowserError(error)}`);
    }
    const session = new TabSession(page, server, {
      query: (candidate) => {
        const current = entry.server;
        if (!current) return undefined;
        const version = current.pageVersion(candidate.modulePath);
        return version > 0 ? `t=${version}` : undefined;
      },
    });
    session.useSink(entry.currentSink);
    entry.session = session;
    entry.tabStarts += 1;
    entry.tabGeneration = this.#browserGeneration;
    entry.loads = 0;
    try {
      await this.#options.onTabOpened?.(page);
      await session.open(signal, job.timeoutMs);
    } catch (error) {
      await this.#closeTab(entry);
      if (error instanceof ExportAbortedError) throw error;
      throw error instanceof ExportInfraError ? error : new ExportInfraError(messageOf(error));
    }
    entry.tabOpenedAt = Date.now();
    entry.tabDepsHash = server.depsHash();
  }

  #tabNeedsReplacement(entry: ProjectEntry, server: ExportServerHandle): boolean {
    const session = entry.session;
    if (!session) return false;
    if (entry.tabGeneration !== this.#browserGeneration) return true;
    if (session.poisoned) return true;
    if ((server.depsHash() ?? null) !== entry.tabDepsHash) return true;
    if (entry.loads > MAX_TAB_LOADS) return true;
    return Date.now() - entry.tabOpenedAt > MAX_TAB_AGE_MS;
  }

  async #startServer(entry: ProjectEntry, state: RunState): Promise<ExportServerHandle> {
    try {
      const server = await startExportServer(entry.root, {
        cacheVariant: CACHE_VARIANT,
        log: (message) => {
          const sink = entry.currentSink;
          if (sink) rawLine(sink, message);
        },
      });
      entry.serverStarts += 1;
      return server;
    } catch (error) {
      state.serverSuspect = true;
      throw new ExportInfraError(`could not start the export server for ${entry.root}: ${messageOf(error)}`);
    }
  }

  #ensureBrowser(signal: AbortSignal): Promise<ExportBrowser> {
    if (this.#closing || signal.aborted) return Promise.reject(new ExportAbortedError());
    const current = this.#browser;
    if (current && this.#browserUsable(current)) return Promise.resolve(current);
    if (this.#browserPromise) return this.#browserPromise;

    // A browser whose process exited (or whose transport is gone) is replaced,
    // and its wrapper is closed before a fresh one launches. This is the
    // same evidence the retry path uses; `isConnected()` alone can lag.
    const stale = current;
    if (stale) this.#forgetBrowser(stale);
    const launching = (async () => {
      if (stale) await this.#closeBrowserWrapper(stale);
      await this.#awaitBrowserCloses();
      return await this.#launchBrowser();
    })();
    const tracked = launching.catch((error: unknown) => {
      this.#browserPromise = null;
      this.#browser = null;
      this.#browserPid = null;
      throw new ExportInfraError(`could not start the export browser: ${messageOf(error)}`);
    });
    this.#browserPromise = tracked;
    // A resolved launch is rediscovered through `#browser`; do not let a stale
    // resolved promise outlive a later process death.
    void tracked.then(
      () => {
        if (this.#browserPromise === tracked) this.#browserPromise = null;
      },
      () => {
        if (this.#browserPromise === tracked) this.#browserPromise = null;
      },
    );
    return tracked;
  }

  #browserUsable(browser: ExportBrowser): boolean {
    return browser.browser.isConnected() && !browser.hasExited();
  }

  async #launchBrowser(): Promise<ExportBrowser> {
    const launched = await launchExportBrowser();
    this.#browser = launched;
    this.#browserPid = launched.pid;
    launched.browser.on("disconnected", () => {
      if (this.#browser !== launched) return;
      this.#forgetBrowser(launched);
      void this.#closeBrowserWrapper(launched);
    });
    return launched;
  }

  #forgetBrowser(browser: ExportBrowser): void {
    if (this.#browser !== browser) return;
    this.#browser = null;
    this.#browserPid = null;
    this.#browserPromise = null;
    // Every tab opened on it is dead; retire them even before Playwright
    // delivers their close/crash events.
    this.#browserGeneration += 1;
  }

  async #discardBrowser(): Promise<void> {
    const browser = this.#browser;
    if (browser) {
      this.#forgetBrowser(browser);
      await this.#closeBrowserWrapper(browser);
    }
    // A disconnect event may already have forgotten it and started closing.
    await this.#awaitBrowserCloses();
  }

  #browserIsDead(): boolean {
    const browser = this.#browser;
    if (!browser) return false;
    return browser.hasExited() || !browser.browser.isConnected();
  }

  /** A real round-trip on the shared context: the definitive liveness check. */
  async #browserResponds(browser: ExportBrowser): Promise<boolean> {
    let page: Page | null = null;
    try {
      page = await withTimeout(
        browser.context.newPage(),
        5_000,
        "the export browser did not respond",
      );
      await withTimeout(page.evaluate(() => 1), 5_000, "the export browser did not respond");
      return true;
    } catch {
      return false;
    } finally {
      if (page) await page.close().catch(() => undefined);
    }
  }

  #closeBrowserWrapper(browser: ExportBrowser): Promise<void> {
    const closing = browser.close().catch((error: unknown) => {
      console.error(`solidraw: warning: ${messageOf(error)}`);
    });
    this.#browserCloses.add(closing);
    void closing.then(
      () => this.#browserCloses.delete(closing),
      () => this.#browserCloses.delete(closing),
    );
    return closing;
  }

  async #awaitBrowserCloses(): Promise<void> {
    while (this.#browserCloses.size > 0) await Promise.allSettled([...this.#browserCloses]);
  }

  async #discardAfterFailure(entry: ProjectEntry, serverSuspect: boolean): Promise<void> {
    await this.#closeTab(entry);
    if (serverSuspect) await this.#closeServer(entry);
  }

  async #closeTab(entry: ProjectEntry): Promise<void> {
    const session = entry.session;
    entry.session = null;
    entry.loads = 0;
    entry.tabDepsHash = null;
    if (!session) return;
    try {
      await session.close();
    } catch {
      /* the tab is already gone; the server lives on */
    }
  }

  async #closeServer(entry: ProjectEntry): Promise<void> {
    const server = entry.server;
    entry.server = null;
    if (!server) return;
    try {
      await server.close();
    } catch (error) {
      console.error(`solidraw: warning: ${messageOf(error)}`);
    }
  }

  async #disposeEntry(entry: ProjectEntry): Promise<void> {
    this.#clearIdleTimer(entry);
    entry.busy = false;
    entry.queue = [];
    entry.currentSink = null;
    await this.#closeTab(entry);
    await this.#closeServer(entry);
  }

  #scheduleIdleTimer(entry: ProjectEntry): void {
    this.#clearIdleTimer(entry);
    if (this.#closing) return;
    const timer = setTimeout(() => {
      entry.idleTimer = null;
      void this.#evictIdle(entry);
    }, this.#idleTimeoutMs);
    // An idle pool must not keep a host process alive by itself.
    timer.unref();
    entry.idleTimer = timer;
  }

  #clearIdleTimer(entry: ProjectEntry): void {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  async #evictIdle(entry: ProjectEntry): Promise<void> {
    await this.#withAdmission(async () => {
      if (this.#closing) return;
      if (this.#projects.get(entry.root) !== entry) return;
      if (entry.busy || entry.reserved > 0 || entry.queue.length > 0) return;
      if (Date.now() - entry.lastUsed < this.#idleTimeoutMs) {
        this.#scheduleIdleTimer(entry);
        return;
      }
      await this.#disposeEntry(entry);
      this.#projects.delete(entry.root);
    });
  }

  #notifyIdle(): void {
    for (const wake of [...this.#idleWaiters]) wake();
  }

  #waitForIdle(signal: AbortSignal): Promise<void> {
    if (this.#closing || signal.aborted) return Promise.reject(new ExportAbortedError());
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new ExportAbortedError());
      };
      const cleanup = () => {
        this.#idleWaiters.delete(wake);
        signal.removeEventListener("abort", onAbort);
      };
      this.#idleWaiters.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  /** Serialize admission/eviction decisions; asynchronous closes stay inside. */
  #withAdmission<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#admissionTail.then(run, run);
    this.#admissionTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #drain(): Promise<void> {
    this.#closing = true;
    for (const controller of this.#controllers) controller.abort();
    this.#notifyIdle();
    while (this.#jobs.size > 0) {
      await Promise.allSettled([...this.#jobs]);
    }
    await this.#withAdmission(async () => {
      // Keep every entry tracked until its resources are gone, so a forced
      // close never misses a server or tab that is still closing.
      for (const entry of [...this.#projects.values()]) await this.#disposeEntry(entry);
      this.#projects.clear();
    });
    const browser = this.#browser;
    if (browser) this.#forgetBrowser(browser);
    this.#browserPromise = null;
    this.#browserPid = null;
    if (browser) await this.#closeBrowserWrapper(browser);
    await this.#awaitBrowserCloses();
  }
}
