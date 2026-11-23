import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";
import solidraw from "vite-plugin-solidraw";
import { HELP, parseCliArgs } from "./args.js";
import { projectSolidPlugin, resolveProjectSolid } from "./project-solid.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export function cliVersion(): string {
  return pkg.version;
}

/** Vite's dep cache stays out of the project so `node_modules` is not filled with editor packages. */
export function viteCacheDir(projectRoot: string): string {
  const id = createHash("sha1").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
  return path.join(tmpdir(), "solidraw-vite", id);
}

export type StartOptions = {
  dir: string;
  port?: number;
  host?: string | true;
  open?: boolean;
};

export async function startServer(options: StartOptions): Promise<ViteDevServer> {
  const root = path.resolve(options.dir);
  const solidDir = resolveProjectSolid(root);
  const cacheDir = viteCacheDir(root);
  const port = options.port ?? 5173;
  const inline: InlineConfig = {
    configFile: false,
    root,
    cacheDir,
    clearScreen: false,
    plugins: [projectSolidPlugin(root), solidraw()],
    resolve: { dedupe: ["solid-js"] },
    server: {
      port,
      strictPort: options.port !== undefined,
      host: options.host,
      open: options.open ?? false,
      fs: { allow: [root, cacheDir, solidDir] },
    },
  };
  const server = await createServer(inline);
  await server.listen();
  server.printUrls();
  server.config.logger.info(`  solid-js  ${solidDir}`);
  server.bindCLIShortcuts({ print: true });
  return server;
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
  if (args.command === "export") {
    throw new Error("solidraw: export is not implemented yet");
  }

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

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
