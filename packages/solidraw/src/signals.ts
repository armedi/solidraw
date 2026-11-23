/**
 * Signal ownership for `solidraw export`.
 *
 * The handlers are installed before the export module graph is loaded and are
 * never removed: replacing them when the lifecycle appears would drop a signal
 * that arrived while the main thread was busy. The lifecycle subscribes a
 * cleanup instead, so a signal during startup waits for whatever has been
 * acquired so far, and a signal before anything is acquired exits immediately.
 */
import { writeSync } from "node:fs";

type Cleanup = () => Promise<void> | void;

const cleanups: Cleanup[] = [];
let received: number | null = null;
let installed = false;

function log(message: string): void {
  try {
    writeSync(2, `solidraw: ${message}\n`);
  } catch {
    /* stderr is gone; exit code still matters */
  }
}

/** Install once, as early as possible; kept for the rest of the process. */
export function installSignalHandlers(): void {
  if (installed) return;
  installed = true;
  const onSignal = (signal: NodeJS.Signals) => {
    if (received !== null) return;
    const code = signal === "SIGINT" ? 130 : 143;
    received = code;
    log(`${signal} received, shutting down`);
    // Cleanup owns the exit, but must not hang on a wedged browser or server.
    const force = setTimeout(() => process.exit(code), 20_000);
    void (async () => {
      for (const cleanup of [...cleanups].reverse()) {
        try {
          await cleanup();
        } catch {
          /* cleanup is best effort */
        }
      }
      clearTimeout(force);
      process.exit(code);
    })();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

/** 130 for SIGINT, 143 for SIGTERM, null before any signal. */
export function signalReceived(): number | null {
  return received;
}

/** Register cleanup to run on a signal; returns a function that removes it. */
export function onShutdown(cleanup: Cleanup): () => void {
  cleanups.push(cleanup);
  return () => {
    const index = cleanups.indexOf(cleanup);
    if (index !== -1) cleanups.splice(index, 1);
  };
}
