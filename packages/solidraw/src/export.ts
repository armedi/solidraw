/**
 * `solidraw export` — the one-shot lifecycle around the transport-neutral
 * engine in `export-engine.ts`.
 *
 * The engine resolves the selection from the filesystem before anything
 * expensive exists; only then does this module start the export server and
 * launch Chromium CONCURRENTLY, each owned by one `Lifecycle` from the moment
 * its promise exists, and open one tab on the bare export surface. The engine
 * inventories, plans, exports, and writes on that tab.
 *
 * One lifecycle owner closes the tab, the browser (with a process kill as the
 * fallback) and the server on success, failure, and SIGINT/SIGTERM. A signal
 * aborts the job and releases everything; the process still exits 130/143 from
 * the process-wide handlers, and stdout stays result-only.
 */
import { writeSync } from "node:fs";
import type { ExportArgs } from "./args.js";
import {
  rawLine,
  runExportJob,
  TabSession,
  type AcquireSession,
  type ExportSink,
} from "./export-engine.js";
import { exportJobFromArgs } from "./export-job.js";
import { startExportServer } from "./export-server.js";
import { assertScratchpadInitialized } from "./scratch.js";
import { onShutdown, signalReceived } from "./signals.js";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function progress(message: string): void {
  console.error(`solidraw: ${message}`);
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

export async function runExport(args: ExportArgs): Promise<void> {
  if (args.scratch) assertScratchpadInitialized(args.dir);
  const job = exportJobFromArgs(args);
  const lifecycle = new Lifecycle();
  const controller = new AbortController();
  if (signalReceived() !== null) controller.abort();

  const sink: ExportSink = {
    stderr(text) {
      try {
        writeSync(2, text);
      } catch {
        /* stderr is gone; exit code still matters */
      }
    },
    file(absolute) {
      // Synchronous: a later failure must not truncate paths already reported.
      writeSync(1, `${absolute}\n`);
    },
    signal: controller.signal,
  };

  // A signal aborts the running job first, then closes whatever exists.
  const removeShutdown = onShutdown(async () => {
    controller.abort();
    await lifecycle.releaseAll();
  });

  const acquire: AcquireSession = async (signal, jobSink) => {
    // Both starts are in flight at once and owned from the moment their
    // promises exist, so a signal during either adopts the late arrival.
    const [server, browser] = await Promise.all([
      lifecycle.own(startExportServer(job.root, { log: (message) => rawLine(jobSink, message) })),
      lifecycle.own(import("./browser.js").then(({ launchExportBrowser }) => launchExportBrowser())),
    ]);

    const tab = await browser.context.newPage();
    const session = new TabSession(tab, server);
    session.useSink(jobSink);
    try {
      await session.open(signal, job.timeoutMs);
    } catch (error) {
      await session.close();
      throw error;
    }
    return { session, release: () => session.close() };
  };

  try {
    await runExportJob(job, sink, acquire);
  } finally {
    removeShutdown();
    await lifecycle.releaseAll();
  }
}
