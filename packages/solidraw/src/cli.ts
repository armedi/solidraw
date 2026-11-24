import { readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HELP, parseCliArgs } from "./args.js";
import { installSignalHandlers } from "./signals.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export function cliVersion(): string {
  return pkg.version;
}

export async function runCli(argv: string[]): Promise<void> {
  const args = parseCliArgs(argv);
  if (args.command === "help") {
    console.log(HELP);
    return;
  }
  if (args.command === "version") {
    console.log(cliVersion());
    return;
  }
  if (args.command === "init") {
    // Scaffolding needs only Node and @clack/prompts; keep Vite, Playwright,
    // and vite-plugin-solidraw out of its module graph.
    const { runInit } = await import("./init.js");
    await runInit(args);
    return;
  }
  if (args.command === "export-stop") {
    installSignalHandlers();
    // The client is light (no Vite, Playwright, or plugin); it either talks to
    // the shared daemon or loads the heavy module graph for a one-shot run.
    const { stopExportDaemon } = await import("./export-daemon-client.js");
    await stopExportDaemon();
    return;
  }
  if (args.command === "export") {
    // Installed before the export module graph (Vite and the plugin) is
    // evaluated, so a signal during startup still exits 130/143 cleanly.
    installSignalHandlers();
    const { runExportCommand } = await import("./export-daemon-client.js");
    await runExportCommand(args);
    return;
  }

  // Vite and the editor are only needed once `open` is running; keeping this
  // import dynamic leaves startup signal handling cheap and predictable.
  const { startServer } = await import("./server.js");
  const server = await startServer({
    dir: args.dir,
    port: args.port,
    host: args.host,
    open: args.open,
  });
  const shutdown = async () => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

/** A failing run must report its last line even when stderr is a pipe. */
function fail(err: unknown): never {
  const message = `${err instanceof Error ? err.message : String(err)}\n`;
  try {
    writeSync(2, message);
  } catch {
    /* stderr is gone; exit code still matters */
  }
  process.exit(1);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli(process.argv.slice(2)).catch(fail);
}
