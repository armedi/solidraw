/**
 * Harness for `solidraw export` end-to-end tests.
 *
 * Everything here observes the CLI from the outside: the real binary as a
 * child process, the files it writes, the project directory it must not
 * touch, and the processes/ports it must release. No product module is
 * imported, so expected values come from `/tmp/sd-export/contracts.md`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { connect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { removeViteCacheDir } from "./tmp-cache.ts";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_PROJECT = path.join(REPO, "e2e/fixtures/export-project");
export const CLI_BIN = path.join(REPO, "packages/solidraw/bin/solidraw.js");
export const EXAMPLE_SOLID = path.join(REPO, "examples/basic/node_modules/solid-js");

/**
 * A throwaway copy of the fixture project. `node_modules` is a directory with
 * one symlink (`solid-js`), exactly like a consumer install, so discovery and
 * the Vite dep cache stay out of the fixture itself.
 */
export function createFixtureProject(): string {
  // Canonical path: a child's cwd is the realpath (macOS /var -> /private/var),
  // so a relative -o resolves there.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "solidraw-export-e2e-")));
  cpSync(FIXTURE_PROJECT, dir, { recursive: true });
  mkdirSync(path.join(dir, "node_modules"));
  symlinkSync(EXAMPLE_SOLID, path.join(dir, "node_modules", "solid-js"), "dir");
  return dir;
}

/** Remove a throwaway project and the Vite dep cache created for it. */
export function removeFixtureProject(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  removeViteCacheDir(dir);
}

let markerSeq = 0;

/** A port that was free a moment ago, for a server this test starts itself. */
export function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Unique per CLI invocation; exported to the child and all of its descendants. */
export function uniqueMarker(label: string): string {
  markerSeq += 1;
  return `solidraw-e2e-${label}-${process.pid}-${Date.now().toString(36)}-${markerSeq}`;
}

export type CliOptions = {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
};

export type CliResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  marker: string;
};

function cliEnv(marker: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, SOLIDRAW_E2E_RUN: marker, ...extra };
}

/** Run the real CLI binary to completion. */
export function runCli(args: string[], options: CliOptions = {}): Promise<CliResult> {
  const { child, marker, stdout, stderr, exit } = spawnCli(args, options);
  const timeoutMs = options.timeoutMs ?? 120_000;
  return new Promise<CliResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`solidraw did not exit within ${timeoutMs}ms\n${stderr()}`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    void exit.then((result) => {
      clearTimeout(timer);
      resolve({ ...result, stdout: stdout(), stderr: stderr(), marker });
    });
  });
}

export type ExportProcess = {
  child: ChildProcess;
  marker: string;
  stdout(): string;
  stderr(): string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
};

/** Start the real CLI binary and keep its streams readable while it runs. */
export function spawnCli(args: string[], options: CliOptions = {}): ExportProcess {
  const marker = uniqueMarker("export");
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    cwd: options.cwd ?? REPO,
    env: cliEnv(marker, options.env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    err += chunk.toString();
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, marker, stdout: () => out, stderr: () => err, exit };
}

export type ProcessTracking = {
  /** Every PID that carried the run's env marker while it was observed. */
  pids: Set<number>;
  /** Every port the CLI process was listening on while it was observed. */
  ports: Set<number>;
  stop(): Promise<void>;
};

/** Sample marker PIDs and the CLI's listening sockets while the run is alive. */
export function trackProcess(run: ExportProcess): ProcessTracking {
  const pids = new Set<number>();
  const ports = new Set<number>();
  let running = true;
  const loop = (async () => {
    while (running) {
      for (const pid of markerPids(run.marker)) pids.add(pid);
      const pid = run.child.pid;
      if (pid !== undefined) {
        for (const port of listeningPorts(pid)) ports.add(port);
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  })();
  return {
    pids,
    ports,
    stop: async () => {
      running = false;
      await loop;
    },
  };
}

/**
 * Process tracking reads other processes' environ and sockets through procfs,
 * which only Linux has; tests built on it skip elsewhere (e.g. macOS).
 */
export const HAS_PROCFS = existsSync("/proc/self/environ");

/** PIDs whose environment contains `NAME=value`. */
export function envPids(name: string, value: string): number[] {
  const needle = `${name}=${value}`;
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let environ: string[];
    try {
      environ = readFileSync(`/proc/${entry}/environ`, "utf8").split("\0");
    } catch {
      // The process exited between readdir and read, or is not ours.
      continue;
    }
    if (environ.includes(needle)) found.push(Number(entry));
  }
  return found;
}

/** PIDs whose environment contains `SOLIDRAW_E2E_RUN=<marker>`. */
export function markerPids(marker: string): number[] {
  return envPids("SOLIDRAW_E2E_RUN", marker);
}

/** The full command line of `pid`, NULs turned into spaces; empty when gone. */
export function pidCommandLine(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

/** A zombie still answers signal 0, so it cannot hide behind the environ scan. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Local LISTEN ports owned by `pid`, resolved through its socket inodes. */
export function listeningPorts(pid: number): number[] {
  const inodes = new Set<string>();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (match) inodes.add(match[1]!);
      } catch {
        // fd closed between readdir and readlink
      }
    }
  } catch {
    return [];
  }
  if (inodes.size === 0) return [];

  const ports = new Set<number>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(table, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10) continue;
      if (fields[3] !== "0A") continue; // TCP_LISTEN
      if (!inodes.has(fields[9]!)) continue;
      const port = Number.parseInt(fields[1]!.split(":")[1]!, 16);
      if (Number.isInteger(port)) ports.add(port);
    }
  }
  return [...ports];
}

/** `ECONNREFUSED` means nothing listens on the port any more. */
export function connectionResult(port: number, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (result: string) => {
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      finish("connected");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      finish(error.code ?? "error");
    });
  });
}

/** Poll an observable condition; never a fixed sleep used as synchronisation. */
export async function waitFor(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

export type Rgba = [number, number, number, number];

export type PngProbe = {
  width: number;
  height: number;
  corner: Rgba;
  center: Rgba;
  /** Requested sample points, in order. */
  points: Rgba[];
  gridTotal: number;
  gridOpaque: number;
  /** Grid samples whose colour/alpha differs from the corner (0,0) pixel. */
  gridNonBackground: number;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Decode a PNG in the Playwright page (canvas `getImageData`): the encoded
 * raster's size and sampled pixels are the observable image, not the SVG size
 * tldraw reports alongside it.
 */
export async function probePng(
  page: Page,
  file: string,
  points: Array<[number, number]> = [],
): Promise<PngProbe> {
  const bytes = readFileSync(file);
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error(`${file} is not a PNG`);
  }
  return page.evaluate(
    async ({ base64, points: requested }) => {
      const binary = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([binary], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("2d canvas is unavailable");
      context.drawImage(bitmap, 0, 0);
      const pixel = (x: number, y: number) => {
        const data = context.getImageData(x, y, 1, 1).data;
        return [data[0]!, data[1]!, data[2]!, data[3]!] as [number, number, number, number];
      };
      const corner = pixel(0, 0);
      const samplePoints = requested.map(([x, y]) => pixel(x, y));
      const stepX = Math.max(1, Math.floor(bitmap.width / 40));
      const stepY = Math.max(1, Math.floor(bitmap.height / 20));
      let gridTotal = 0;
      let gridOpaque = 0;
      let gridNonBackground = 0;
      for (let y = 0; y < bitmap.height; y += stepY) {
        for (let x = 0; x < bitmap.width; x += stepX) {
          const sample = pixel(x, y);
          gridTotal += 1;
          if (sample[3] > 0) gridOpaque += 1;
          const distance = Math.max(
            Math.abs(sample[0] - corner[0]),
            Math.abs(sample[1] - corner[1]),
            Math.abs(sample[2] - corner[2]),
            Math.abs(sample[3] - corner[3]),
          );
          if (sample[3] > 0 && distance > 16) gridNonBackground += 1;
        }
      }
      const center = pixel(Math.floor(bitmap.width / 2), Math.floor(bitmap.height / 2));
      const width = bitmap.width;
      const height = bitmap.height;
      bitmap.close();
      return {
        width,
        height,
        corner,
        center,
        points: samplePoints,
        gridTotal,
        gridOpaque,
        gridNonBackground,
      };
    },
    { base64: bytes.toString("base64"), points },
  );
}

export type SvgProbe = {
  parserError: string | null;
  tag: string;
  width: number;
  height: number;
  viewBox: string | null;
  textElements: number;
  present: Record<string, boolean>;
  absent: Record<string, boolean>;
};

/** Parse an SVG with the page's own XML parser and inspect its rendered text. */
export async function probeSvg(
  page: Page,
  file: string,
  expectations: { present?: string[]; absent?: string[] } = {},
): Promise<SvgProbe> {
  const text = readFileSync(file, "utf8");
  return page.evaluate(
    ({ source, present, absent }) => {
      const document_ = new DOMParser().parseFromString(source, "image/svg+xml");
      const parserError = document_.querySelector("parsererror");
      const root = document_.documentElement;
      const content = root.textContent ?? "";
      return {
        parserError: parserError ? parserError.textContent.slice(0, 300) : null,
        tag: root.tagName,
        width: Number.parseFloat(root.getAttribute("width") ?? "NaN"),
        height: Number.parseFloat(root.getAttribute("height") ?? "NaN"),
        viewBox: root.getAttribute("viewBox"),
        textElements: document_.querySelectorAll("text").length,
        present: Object.fromEntries(present.map((needle) => [needle, content.includes(needle)])),
        absent: Object.fromEntries(absent.map((needle) => [needle, content.includes(needle)])),
      };
    },
    { source: text, present: expectations.present ?? [], absent: expectations.absent ?? [] },
  );
}
