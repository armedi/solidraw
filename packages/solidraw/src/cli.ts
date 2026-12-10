import { readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildProgram } from "./args.js";
import { installSignalHandlers } from "./signals.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export function cliVersion(): string {
  return pkg.version;
}

/**
 * The bundled agent manual. It lives at the package root, so `../SKILL.md`
 * resolves from both `src/cli.ts` (tests) and `dist/cli.js` (built and packed),
 * the same way `../package.json` does.
 */
export function cliSkillText(): string {
  return readFileSync(new URL("../SKILL.md", import.meta.url), "utf8").replace(/\n*$/, "\n");
}

export function printSkill(): void {
  // `solidraw skill | head` closes the pipe early; an EPIPE there is not a
  // failure. The error can surface as an event (pipes) or as a throw from a
  // non-blocking stream already known to be broken.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
  });
  try {
    process.stdout.write(cliSkillText());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPIPE") throw err;
  }
}

export async function runCli(argv: string[]): Promise<void> {
  // Nothing is awaited before parseAsync: Commander handles help, version, and
  // usage errors during parsing, so none of those paths loads a subcommand
  // module. Each handler below keeps its own import dynamic, so `skill` loads
  // nothing but Node builtins, and `export --stop` avoids Vite and Playwright.
  await buildProgram(cliVersion(), {
    skill: () => printSkill(),

    export: async (args) => {
      installSignalHandlers();
      if (args.command === "export-stop") {
        // The client is light (no Vite, Playwright, or plugin): it either talks
        // to the shared daemon or loads the heavy module graph for a one-shot.
        const { stopExportDaemon } = await import("./export-daemon-client.js");
        await stopExportDaemon();
        return;
      }
      // The signal handlers are installed before the export module graph (Vite
      // and the plugin) is evaluated, so a signal during startup still exits
      // 130/143 cleanly.
      const { runExportCommand } = await import("./export-daemon-client.js");
      await runExportCommand(args);
    },

    open: async (args) => {
      // Vite and the editor are only needed once `open` is running; keeping
      // this import dynamic leaves startup signal handling cheap.
      const { startServer } = await import("./server.js");
      const server = await startServer({
        dir: args.dir,
        port: args.port,
        host: args.host,
        open: args.open,
        page: args.page,
        scratch: args.scratch,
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
    },

    upgrade: async (args) => {
      // The upgrader only needs Node builtins and the package manager; the
      // heavy Vite/Playwright graph stays out of this path.
      const { runUpgrade } = await import("./upgrade.js");
      await runUpgrade(args);
    },
  }).parseAsync(argv, { from: "user" });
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
