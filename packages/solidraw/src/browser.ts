/**
 * Headless Chromium for `solidraw export`.
 *
 * Loaded only by the export command. The browser process is owned through
 * `chromium.launchServer()`: `BrowserServer.kill()` is the supported fallback
 * when a graceful `close()` does not finish, so a wedged browser cannot survive
 * the CLI.
 *
 * Playwright's own signal handlers are off; the CLI is the one lifecycle owner.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserServer,
  type LaunchOptions,
} from "playwright-core";
import { withTimeout } from "./timeout.js";

const require = createRequire(import.meta.url);

function playwrightVersion(): string {
  try {
    return (require("playwright-core/package.json") as { version: string }).version;
  } catch {
    return "latest";
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Installed browser names, in preference order. */
const SYSTEM_EXECUTABLE_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "msedge",
];

/**
 * Candidate paths for a system Chrome/Chromium/Edge: every PATH directory for
 * each preferred executable name, then the fixed install locations for the
 * platform. Pure so the discovery order is testable; production passes the
 * process platform, env and PATH.
 */
export function systemBrowserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, pathValue: string): string[] {
  const candidates: string[] = [];
  const dirs = pathValue.split(path.delimiter).filter((dir) => dir !== "");
  for (const name of SYSTEM_EXECUTABLE_NAMES) {
    for (const dir of dirs) candidates.push(path.join(dir, name));
  }
  if (platform === "darwin") {
    for (const app of [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Chromium.app/Contents/MacOS/Chromium",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]) {
      candidates.push(path.join("/Applications", app));
    }
  } else if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
      (root): root is string => typeof root === "string" && root !== "",
    );
    for (const root of roots) {
      candidates.push(path.join(root, "Google/Chrome/Application/chrome.exe"));
      candidates.push(path.join(root, "Microsoft/Edge/Application/msedge.exe"));
    }
  }
  return [...new Set(candidates)];
}

/** Root needs `--no-sandbox`; containers benefit from `/dev/shm` avoidance. */
function launchArgs(): string[] {
  const args = ["--disable-dev-shm-usage"];
  if (typeof process.getuid === "function" && process.getuid() === 0) args.push("--no-sandbox");
  return args;
}

type LaunchTarget = { label: string; options: LaunchOptions };

function managedTargets(): LaunchTarget[] {
  // Playwright 1.64's headless launch uses the headless shell when it is
  // installed, even though `executablePath()` reports the full Chromium build.
  // Only a real launch proves which managed browser exists, so try the default
  // headless target first and the full build next.
  const targets: LaunchTarget[] = [{ label: "Playwright's Chromium", options: {} }];
  try {
    const full = chromium.executablePath();
    if (full && existsSync(full)) targets.push({ label: "Playwright's full Chromium", options: { channel: "chromium" } });
  } catch {
    /* no managed browser for this playwright-core revision */
  }
  return targets;
}

function systemTargets(): LaunchTarget[] {
  return systemBrowserCandidates(process.platform, process.env, process.env.PATH ?? "")
    .filter((candidate) => existsSync(candidate))
    .map((candidate) => ({ label: `system browser ${candidate}`, options: { executablePath: candidate } }));
}

function isMissingExecutable(error: unknown): boolean {
  return /Executable doesn't exist at/.test(messageOf(error));
}

function missingBrowserMessage(): string {
  return [
    "solidraw: could not find a headless Chromium for export.",
    "",
    "Install the browser revision this CLI expects:",
    `  npx playwright@${playwrightVersion()} install chromium`,
    "",
    "or set SOLIDRAW_CHROMIUM to the path of a Chrome/Chromium executable.",
    "`solidraw open` does not need a browser.",
  ].join("\n");
}

export type ExportBrowser = {
  browser: Browser;
  /** One shared context; every export page is a tab in it. */
  context: BrowserContext;
  /**
   * PID of the launched browser process, or null when Playwright did not
   * expose it. A long-lived daemon records this so a forced stop can kill the
   * process tree even if the pool cannot close gracefully.
   */
  pid: number | null;
  /**
   * True once the launched browser process has exited, by `ChildProcess`
   * `exitCode`/`signalCode`. This is the process-level evidence a pool uses to
   * decide a browser must be replaced even while the CDP transport still
   * answers `isConnected()`.
   */
  hasExited(): boolean;
  /** Idempotent; closes tabs, the browser, then kills its process if close hangs. */
  close(): Promise<void>;
};

async function killServer(server: BrowserServer): Promise<void> {
  try {
    await withTimeout(server.kill(), 3000, "the browser process did not exit after kill()");
  } catch {
    /* fall through to the raw process signal */
  }
  const process_ = server.process();
  if (process_ && process_.exitCode === null && process_.signalCode === null) {
    try {
      process_.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    await withTimeout(
      new Promise<void>((resolve) => process_.once("exit", () => resolve())),
      3000,
      "the browser process did not exit after SIGKILL",
    ).catch(() => undefined);
  }
}

export async function launchExportBrowser(): Promise<ExportBrowser> {
  const explicit = process.env.SOLIDRAW_CHROMIUM;
  if (explicit !== undefined && explicit !== "" && !existsSync(explicit)) {
    throw new Error(`solidraw: SOLIDRAW_CHROMIUM points to a missing file: ${explicit}`);
  }

  const targets: LaunchTarget[] =
    explicit !== undefined && explicit !== ""
      ? [{ label: "SOLIDRAW_CHROMIUM", options: { executablePath: explicit } }]
      : [...managedTargets(), ...systemTargets()];

  const base: LaunchOptions = {
    headless: true,
    args: launchArgs(),
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    timeout: 15_000,
  };

  let server: BrowserServer | null = null;
  for (const target of targets) {
    try {
      server = await chromium.launchServer({ ...base, ...target.options });
      break;
    } catch (error) {
      if (explicit !== undefined && explicit !== "") {
        throw new Error(`solidraw: could not start the browser from SOLIDRAW_CHROMIUM (${explicit}): ${messageOf(error)}`);
      }
      if (isMissingExecutable(error)) continue;
      throw new Error(`solidraw: could not start ${target.label}: ${messageOf(error)}`);
    }
  }
  if (!server) throw new Error(missingBrowserMessage());

  let browser: Browser;
  try {
    browser = await chromium.connect(server.wsEndpoint());
  } catch (error) {
    await killServer(server);
    throw new Error(`solidraw: could not connect to the export browser: ${messageOf(error)}`);
  }

  let context: BrowserContext;
  try {
    context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  } catch (error) {
    await withTimeout(browser.close(), 2000, "the export browser did not disconnect").catch(() => undefined);
    await killServer(server);
    throw new Error(`solidraw: could not open an export browser window: ${messageOf(error)}`);
  }

  const child = server.process();
  const pid = child?.pid ?? null;
  const hasExited = (): boolean =>
    child === null || child.exitCode !== null || child.signalCode !== null;

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      // Every tab lives in this context.
      await withTimeout(context.close(), 2000, "the export tabs did not close").catch(() => undefined);
      // For a connected browser this disconnects; the launched process is
      // released below.
      await withTimeout(browser.close(), 2000, "the export browser did not disconnect").catch(() => undefined);
      const graceful = await withTimeout(server.close(), 3000, "the export browser did not close")
        .then(() => true)
        .catch(() => false);
      if (!graceful) await killServer(server);
      else {
        const process_ = server.process();
        if (process_ && process_.exitCode === null && process_.signalCode === null) await killServer(server);
      }
    })());

  return { browser, context, pid, hasExited, close };
}
