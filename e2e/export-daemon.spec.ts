/**
 * Behaviour tests for the shared export daemon, through the real CLI binary.
 *
 * Every child gets a spec-private temp dir (so a developer's daemon is never
 * touched) and a stable suite marker in its environment. The daemon and its
 * browser inherit both from the client that spawned them, so `/proc` scans can
 * find them no matter which call won the election.
 */
import { expect, test, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createFixtureProject,
  envPids,
  HAS_PROCFS,
  pidAlive,
  pidCommandLine,
  probePng,
  probeSvg,
  runCli,
  spawnCli,
  waitFor,
  type CliResult,
  type ExportProcess,
} from "./export-cli-harness.ts";

const RUN_TMP = mkdtempSync(path.join(tmpdir(), "solidraw-daemon-e2e-"));
const SUITE = `solidraw-daemon-${process.pid}-${Date.now().toString(36)}`;
const STATE_DIR = path.join(RUN_TMP, "solidraw-export-daemon");
const OUT = path.join(RUN_TMP, "out");

const BASE_ENV: Record<string, string> = {
  TMPDIR: RUN_TMP,
  TMP: RUN_TMP,
  TEMP: RUN_TMP,
  SOLIDRAW_DAEMON_E2E_SUITE: SUITE,
};

const DETERMINISTIC_PAGE = `export default function Deterministic() {
  return (
    <>
      <rect id="filled" x={0} y={0} w={120} h={60} dash="solid" color="red" fill="solid" />
      <rect id="outline" x={160} y={0} w={120} h={60} dash="solid" color="blue" />
      <text id="label" x={0} y={100}>Deterministic export</text>
    </>
  );
}
`;

const FRESH_COMPONENT = `export default function Label(props: { text: string }) {
  return <text x={40} y={40}>{props.text + " component1"}</text>;
}
`;

const FRESH_PAGE = `import Label from "../components/Label";

export default function Fresh() {
  return <Label text="Fresh page1" />;
}
`;

function cli(args: string[], extra: Record<string, string> = {}, timeoutMs?: number): Promise<CliResult> {
  return runCli(args, { env: { ...BASE_ENV, ...extra }, timeoutMs });
}

const out = (name: string): string => path.join(OUT, name);

function suitePids(): number[] {
  return envPids("SOLIDRAW_DAEMON_E2E_SUITE", SUITE);
}

function daemonPids(): number[] {
  return suitePids().filter((pid) => pidCommandLine(pid).includes("export-daemon-main.js"));
}

function stateFiles(): string[] {
  try {
    return readdirSync(STATE_DIR).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
}

function lockFiles(): string[] {
  try {
    return readdirSync(STATE_DIR).filter((name) => name.endsWith(".lock"));
  } catch {
    return [];
  }
}

type DaemonState = {
  pid: number;
  port: number;
  token: string;
  key: string;
  installId: string;
  browserPid: number | null;
  /** Proof the browser pid is still the launched Chromium; see the key module. */
  browserIdentity?: { start: string | null; exe: string | null } | null;
};

function currentState(): DaemonState {
  const files = stateFiles();
  expect(files, "exactly one daemon state file").toHaveLength(1);
  return JSON.parse(readFileSync(path.join(STATE_DIR, files[0]!), "utf8")) as DaemonState;
}

function statePath(): string {
  const files = stateFiles();
  expect(files, "a state file to corrupt").toHaveLength(1);
  return path.join(STATE_DIR, files[0]!);
}

/** Gone from /proc entirely: stricter than signal 0, which zombies answer. */
function processGone(pid: number): boolean {
  return !existsSync(`/proc/${pid}`);
}

/** A pid that is certainly dead (the child was reaped before we use it). */
async function recentlyDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await waitFor(() => processGone(pid), 5_000, `dead helper ${pid} never disappeared`);
  return pid;
}

function normalizeSvg(source: string): string {
  return source
    // Every shape/renderer id is a random per-export UUID.
    .replace(/solidraw-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID")
    // A reused tab publishes a higher DOM/export counter on each export.
    .replace(/_export_\d+_+r_?[0-9a-z]+_+/g, "_export_N_rN_")
    .replace(/_export_\d+_/g, "_export_N_")
    .replace(/solidraw-export-\d+-/g, "solidraw-export-N-");
}

/** Decoded RGBA comparison: the encoded PNG is not the observable image. */
async function expectSamePixels(page: Page, first: string, second: string): Promise<void> {
  const [a, b] = [readFileSync(first), readFileSync(second)];
  const result = await page.evaluate(
    async ({ a64, b64 }) => {
      const decode = async (base64: string) => {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("2d canvas is unavailable");
        context.drawImage(bitmap, 0, 0);
        const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        return { width: bitmap.width, height: bitmap.height, data };
      };
      const [first, second] = await Promise.all([decode(a64), decode(b64)]);
      if (first.width !== second.width || first.height !== second.height) {
        return { same: false, width: first.width, height: first.height, other: [second.width, second.height], differing: -1 };
      }
      let differing = 0;
      for (let index = 0; index < first.data.length; index += 4) {
        if (
          first.data[index] !== second.data[index] ||
          first.data[index + 1] !== second.data[index + 1] ||
          first.data[index + 2] !== second.data[index + 2] ||
          first.data[index + 3] !== second.data[index + 3]
        ) {
          differing += 1;
        }
      }
      return { same: differing === 0, width: first.width, height: first.height, other: [second.width, second.height], differing };
    },
    { a64: a.toString("base64"), b64: b.toString("base64") },
  );
  expect(result.same, `pixels differ: ${JSON.stringify(result)}`).toBe(true);
}

function expectPaths(result: CliResult, expected: string[]): string[] {
  expect(result.code, result.stderr).toBe(0);
  expect(result.signal, result.stderr).toBeNull();
  const lines = result.stdout.split("\n");
  expect(lines.pop(), `stdout must end with a newline: ${JSON.stringify(result.stdout)}`).toBe("");
  expect(lines.map((file) => path.basename(file))).toEqual(expected);
  for (const line of lines) {
    expect(path.isAbsolute(line), line).toBe(true);
    expect(existsSync(line), line).toBe(true);
  }
  return lines;
}

test.describe("shared export daemon", () => {
  test.describe.configure({ mode: "serial", timeout: 300_000 });
  // Every daemon assertion finds the daemon and its browser through procfs.
  test.skip(!HAS_PROCFS, "daemon process tracking needs Linux procfs");

  let project = "";
  let freshPageFile = "";
  let freshComponentFile = "";
  let originalFreshPage = "";
  let originalFreshComponent = "";

  test.beforeAll(() => {
    project = createFixtureProject();
    mkdirSync(path.join(project, "components"), { recursive: true });
    writeFileSync(path.join(project, "pages/deterministic.tsx"), DETERMINISTIC_PAGE);
    freshPageFile = path.join(project, "pages/fresh.tsx");
    freshComponentFile = path.join(project, "components/Label.tsx");
    originalFreshPage = FRESH_PAGE;
    originalFreshComponent = FRESH_COMPONENT;
    writeFileSync(freshPageFile, originalFreshPage);
    writeFileSync(freshComponentFile, originalFreshComponent);
  });

  test.beforeEach(async () => {
    // Every test starts with no daemon: state is never carried across tests.
    const stopped = await cli(["export", "--stop"], {}, 90_000);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toBe("");
    expect(stateFiles()).toEqual([]);
    expect(lockFiles()).toEqual([]);
  });

  test.afterAll(async () => {
    try {
      await cli(["export", "--stop"], {}, 90_000);
    } catch {
      /* best effort */
    }
    try {
      await waitFor(() => suitePids().length === 0, 30_000, `processes left behind: ${suitePids().join(", ")}`);
    } catch {
      /* the report below is the assertion */
    }
    rmSync(project, { recursive: true, force: true });
    rmSync(RUN_TMP, { recursive: true, force: true });
  });

  test("--no-daemon and SOLIDRAW_EXPORT_DAEMON=0 create no daemon and no state file", async () => {
    const direct = await cli(["export", project, "--page", "deterministic", "--no-daemon", "-o", out("no-daemon")]);
    expect(expectPaths(direct, ["deterministic.png"])).toHaveLength(1);
    expect(stateFiles(), "--no-daemon writes no state").toEqual([]);
    expect(daemonPids(), "--no-daemon starts no daemon").toEqual([]);

    const envOff = await cli(
      ["export", project, "--page", "deterministic", "-o", out("env-off")],
      { SOLIDRAW_EXPORT_DAEMON: "0" },
    );
    expect(expectPaths(envOff, ["deterministic.png"])).toHaveLength(1);
    expect(stateFiles(), "SOLIDRAW_EXPORT_DAEMON=0 writes no state").toEqual([]);
    expect(daemonPids(), "SOLIDRAW_EXPORT_DAEMON=0 starts no daemon").toEqual([]);
    await waitFor(() => suitePids().length === 0, 15_000, "processes left after one-shot exports");
  });

  test("cold and warm daemon runs match --no-daemon exactly on a deterministic page", async ({ page }) => {
    const referencePng = await cli([
      "export", project, "--page", "deterministic", "--no-daemon", "-o", out("reference-png"),
    ]);
    expect(expectPaths(referencePng, ["deterministic.png"])).toHaveLength(1);
    const referenceSvg = await cli([
      "export", project, "--page", "deterministic", "--no-daemon", "-f", "svg", "-o", out("reference-svg"),
    ]);
    expect(expectPaths(referenceSvg, ["deterministic.svg"])).toHaveLength(1);

    const coldStart = Date.now();
    const coldPng = await cli(["export", project, "--page", "deterministic", "-o", out("cold-png")]);
    const coldMs = Date.now() - coldStart;
    expectPaths(coldPng, ["deterministic.png"]);
    const coldState = currentState();
    expect(pidAlive(coldState.pid)).toBe(true);

    const warmStart = Date.now();
    const warmSvg = await cli(["export", project, "--page", "deterministic", "-f", "svg", "-o", out("warm-svg")]);
    const warmSvgMs = Date.now() - warmStart;
    expectPaths(warmSvg, ["deterministic.svg"]);
    expect(currentState().pid, "the second call reuses the daemon").toBe(coldState.pid);

    const warmPngStart = Date.now();
    const warmPng = await cli(["export", project, "--page", "deterministic", "-o", out("warm-png")]);
    const warmPngMs = Date.now() - warmPngStart;
    expectPaths(warmPng, ["deterministic.png"]);
    expect(currentState().pid, "still the same daemon").toBe(coldState.pid);

    console.log(
      `daemon timing (reported, not asserted): cold png ${coldMs}ms, warm svg ${warmSvgMs}ms, warm png ${warmPngMs}ms`,
    );

    // PNG: decoded pixels are the observable image.
    await expectSamePixels(page, path.join(out("reference-png"), "deterministic.png"), path.join(out("cold-png"), "deterministic.png"));
    await expectSamePixels(page, path.join(out("reference-png"), "deterministic.png"), path.join(out("warm-png"), "deterministic.png"));
    await expectSamePixels(page, path.join(out("cold-png"), "deterministic.png"), path.join(out("warm-png"), "deterministic.png"));

    // SVG: byte-equal after normalizing only generated ids/counters.
    const reference = normalizeSvg(readFileSync(path.join(out("reference-svg"), "deterministic.svg"), "utf8"));
    const warm = normalizeSvg(readFileSync(path.join(out("warm-svg"), "deterministic.svg"), "utf8"));
    expect(warm).toBe(reference);
    const parsed = await probeSvg(page, path.join(out("warm-svg"), "deterministic.svg"), {
      present: ["Deterministic export"],
    });
    expect(parsed.parserError).toBeNull();
    expect(parsed.present["Deterministic export"]).toBe(true);
  });

  test("a warm daemon sees page and imported-component edits immediately", async ({ page }) => {
    expectPaths(
      await cli(["export", project, "--page", "fresh", "-f", "svg", "-o", out("fresh-1")]),
      ["fresh.svg"],
    );
    const first = await probeSvg(page, path.join(out("fresh-1"), "fresh.svg"), {
      present: ["Fresh page1 component1"],
    });
    expect(first.present["Fresh page1 component1"]).toBe(true);

    // Edit the page module only; export immediately (no wait, no watcher).
    writeFileSync(freshPageFile, originalFreshPage.replace("Fresh page1", "Fresh page2"));
    expectPaths(
      await cli(["export", project, "--page", "fresh", "-f", "svg", "-o", out("fresh-2")]),
      ["fresh.svg"],
    );
    const second = await probeSvg(page, path.join(out("fresh-2"), "fresh.svg"), {
      present: ["Fresh page2 component1"],
      absent: ["Fresh page1 component1"],
    });
    expect(second.present["Fresh page2 component1"]).toBe(true);
    expect(second.absent["Fresh page1 component1"]).toBe(false);

    // Edit only the imported child component; export immediately.
    writeFileSync(freshComponentFile, originalFreshComponent.replace("component1", "component2"));
    expectPaths(
      await cli(["export", project, "--page", "fresh", "-f", "svg", "-o", out("fresh-3")]),
      ["fresh.svg"],
    );
    const third = await probeSvg(page, path.join(out("fresh-3"), "fresh.svg"), {
      present: ["Fresh page2 component2"],
      absent: ["Fresh page2 component1"],
    });
    expect(third.present["Fresh page2 component2"]).toBe(true);
    expect(third.absent["Fresh page2 component1"]).toBe(false);

    writeFileSync(freshPageFile, originalFreshPage);
    writeFileSync(freshComponentFile, originalFreshComponent);
  });

  test("three concurrent cold calls elect exactly one daemon and one state file", async () => {
    const results = await Promise.all(
      [1, 2, 3].map((index) =>
        cli(["export", project, "--page", "deterministic", "-o", out(`concurrent-${index}`)], {}, 240_000),
      ),
    );
    for (const result of results) {
      expectPaths(result, ["deterministic.png"]);
    }
    await waitFor(() => daemonPids().length === 1, 30_000, `daemons: ${daemonPids().join(", ")}`);
    expect(stateFiles(), "one state file").toHaveLength(1);
    const state = currentState();
    expect(pidAlive(state.pid)).toBe(true);
    for (let index = 1; index <= 3; index += 1) {
      expect(existsSync(path.join(out(`concurrent-${index}`), "deterministic.png")), `output ${index}`).toBe(true);
    }
  });

  test("SIGINT during a daemon export exits 130 with empty stdout; the daemon survives", async () => {
    // Warm the daemon so the interrupted job is not racing its startup.
    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("sigint-warm")]),
      ["deterministic.png"],
    );
    const pid = currentState().pid;

    const run: ExportProcess = spawnCli(
      ["export", project, "--page", "home", "--page", "diagram", "-o", out("sigint")],
      { env: BASE_ENV },
    );
    await waitFor(
      () => run.stderr().includes("page home (pages/home.tsx) ready") || run.child.exitCode !== null,
      90_000,
      `the job never reached the page phase\n${run.stderr()}`,
    );
    expect(run.child.exitCode, run.stderr()).toBeNull();
    run.child.kill("SIGINT");
    const exit = await run.exit;
    expect(exit).toEqual({ code: 130, signal: null });
    expect(run.stdout(), "an interrupted run prints no result paths").toBe("");

    // The daemon stays healthy for the next request, on the same process.
    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("sigint-after")]),
      ["deterministic.png"],
    );
    expect(currentState().pid).toBe(pid);
  });

  test("stale state (dead pid and garbage) heals transparently", async () => {
    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("stale-seed")]),
      ["deterministic.png"],
    );
    const real = currentState();
    const file = statePath();
    const stopped = await cli(["export", "--stop"]);
    expect(stopped.code).toBe(0);
    expect(stateFiles()).toEqual([]);
    expect(lockFiles()).toEqual([]);

    const deadPid = await recentlyDeadPid();
    writeFileSync(
      file,
      JSON.stringify({ ...real, pid: deadPid, port: 9, token: "dead", browserPid: null }),
      { mode: 0o600 },
    );
    const healed = await cli(["export", project, "--page", "deterministic", "-o", out("stale-healed")]);
    expectPaths(healed, ["deterministic.png"]);
    const replaced = currentState();
    expect(replaced.pid).not.toBe(deadPid);
    expect(pidAlive(replaced.pid)).toBe(true);

    expect((await cli(["export", "--stop"])).code).toBe(0);
    writeFileSync(file, "this is not a state file", { mode: 0o600 });
    const garbage = await cli(["export", project, "--page", "deterministic", "-o", out("stale-garbage")]);
    expectPaths(garbage, ["deterministic.png"]);
    expect(stateFiles()).toHaveLength(1);
    expect(pidAlive(currentState().pid)).toBe(true);
  });

  test("a SIGKILLed daemon is replaced, and a reported file fails instead of duplicating", async ({ page }) => {
    // Reference dimensions for the two pages, from the in-process path.
    const reference = await cli([
      "export", project, "--page", "home", "--page", "diagram", "--no-daemon", "-o", out("kill-reference"),
    ]);
    const referenceFiles = expectPaths(reference, ["home.png", "diagram.png"]);
    const referenceSizes = await Promise.all(referenceFiles.map((file) => probePng(page, file)));

    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("kill-warm")]),
      ["deterministic.png"],
    );

    // (a) Killed before any result path: retry (or fall back) and succeed.
    const beforeFiles: ExportProcess = spawnCli(
      ["export", project, "--page", "home", "--page", "diagram", "-o", out("kill-before-files")],
      { env: BASE_ENV },
    );
    await waitFor(
      () => beforeFiles.stderr().includes("page home (pages/home.tsx) ready") || beforeFiles.child.exitCode !== null,
      90_000,
      `the job never reached the page phase\n${beforeFiles.stderr()}`,
    );
    expect(beforeFiles.child.exitCode, beforeFiles.stderr()).toBeNull();
    const firstVictim = currentState().pid;
    process.kill(firstVictim, "SIGKILL");
    const beforeExit = await beforeFiles.exit;
    expect(beforeExit, beforeFiles.stderr()).toEqual({ code: 0, signal: null });
    const beforeLines = beforeFiles.stdout().split("\n").filter(Boolean);
    expect(beforeLines.map((file) => path.basename(file))).toEqual(["home.png", "diagram.png"]);
    for (const file of beforeLines) expect(existsSync(file), file).toBe(true);
    const sizes = await Promise.all(beforeLines.map((file) => probePng(page, file)));
    expect(sizes.map((size) => [size.width, size.height])).toEqual(
      referenceSizes.map((size) => [size.width, size.height]),
    );
    await waitFor(() => daemonPids().length === 1, 40_000, `no replacement daemon: ${daemonPids().join(", ")}`);

    // (b) Killed after the first result path: fail clearly, never duplicate stdout.
    const afterFiles: ExportProcess = spawnCli(
      ["export", project, "--page", "home", "--page", "diagram", "-o", out("kill-after-files")],
      { env: BASE_ENV },
    );
    await waitFor(
      () => afterFiles.stdout().includes("home.png") || afterFiles.child.exitCode !== null,
      90_000,
      `no file was reported\n${afterFiles.stderr()}`,
    );
    expect(afterFiles.child.exitCode, afterFiles.stderr()).toBeNull();
    process.kill(currentState().pid, "SIGKILL");
    const afterExit = await afterFiles.exit;
    expect(afterExit).toEqual({ code: 1, signal: null });
    const afterLines = afterFiles.stdout().split("\n").filter(Boolean);
    expect(afterLines.map((file) => path.basename(file))).toEqual(["home.png"]);
    expect(afterFiles.stderr().trim().split("\n").at(-1)).toContain("stopped before the export finished");

    // The recorded browser tree of the killed daemon must not survive --stop.
    const stopped = await cli(["export", "--stop"]);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toBe("");
    expect(stateFiles()).toEqual([]);
    expect(lockFiles()).toEqual([]);
    await waitFor(() => suitePids().length === 0, 30_000, `orphans after --stop: ${suitePids().join(", ")}`);
  });

  test("--stop removes the daemon, its browser, the state and the lock; it is idempotent", async () => {
    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("stop")]),
      ["deterministic.png"],
    );
    const state = currentState();
    expect(state.browserPid, "the shared browser is published").toBeGreaterThan(0);
    // A forced stop must be able to prove the pid is still this browser: a
    // recorded pid alone could be reused by an unrelated process later.
    expect(state.browserIdentity, "the published browser identity").not.toBeNull();
    expect(state.browserIdentity!.start ?? state.browserIdentity!.exe).toBeTruthy();

    const stopped = await cli(["export", "--stop"]);
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.signal).toBeNull();
    expect(stopped.stdout, "nothing on stdout").toBe("");
    expect(stopped.stderr.trim().split("\n").filter(Boolean), "one stderr line").toHaveLength(1);
    expect(stopped.stderr).toContain("stopped the export daemon");

    expect(stateFiles()).toEqual([]);
    expect(lockFiles()).toEqual([]);
    await waitFor(() => processGone(state.pid), 15_000, `daemon ${state.pid} is still running`);
    await waitFor(() => processGone(state.browserPid!), 15_000, `browser ${state.browserPid} is still running`);
    await waitFor(() => suitePids().length === 0, 15_000, `processes left: ${suitePids().join(", ")}`);

    const again = await cli(["export", "--stop"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe("");
    expect(again.stderr.trim().split("\n").filter(Boolean), "one stderr line").toHaveLength(1);
    expect(again.stderr).toContain("no export daemon is running");
  });

  test("SOLIDRAW_EXPORT_IDLE_MS makes the daemon exit and leave no processes", async () => {
    const started = Date.now();
    expectPaths(
      await cli(["export", project, "--page", "deterministic", "-o", out("idle")], {
        SOLIDRAW_EXPORT_IDLE_MS: "1500",
      }),
      ["deterministic.png"],
    );
    const state = currentState();
    expect(pidAlive(state.pid)).toBe(true);
    await waitFor(() => stateFiles().length === 0, 60_000, "the idle daemon left its state file");
    await waitFor(() => processGone(state.pid), 30_000, `idle daemon ${state.pid} is still running`);
    await waitFor(() => suitePids().length === 0, 30_000, `processes left after idle exit: ${suitePids().join(", ")}`);
    expect(lockFiles()).toEqual([]);
    console.log(`idle daemon exited ${Date.now() - started}ms after the run started`);
  });
});
