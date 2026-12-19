/**
 * Integration tests for the warm export pool: real Chromium, real export
 * servers, temp copies of `examples/basic` with `node_modules` symlinked (the
 * same shape as `e2e/export-harness.ts#createExportProject`).
 *
 * Timing is never asserted; reuse is proven with the pool's counters and a
 * Chromium PID that must not change. Images are compared exactly: PNG decoded
 * pixels, SVG after normalizing only generated ids/counters. The pages added
 * here avoid draw-style jitter on purpose.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { ExportInfraError, ExportPageError, type ExportSink } from "../src/export-engine.ts";
import type { ExportJob } from "../src/export-job.ts";
import { ExportPool, readableBrowserError, type ExportPoolOptions } from "../src/export-pool.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const EXAMPLE = path.join(REPO, "examples/basic");
const TIMEOUT = 180_000;

const STABLE_PAGE = `export default function Stable() {
  return (
    <frame name="Stable" w={420} h={240}>
      <text x={20} y={40} color="black" font="sans" >Stable heading</text>
      <rect x={20} y={70} w={150} h={60} color="blue" fill="solid" dash="solid" />
      <rect x={200} y={70} w={150} h={60} color="green" fill="semi" dash="dashed" />
      <rect x={200} y={150} w={150} h={60} color="red" fill="none" dash="dotted" />
    </frame>
  );
}
`;

const FRESH_PAGE = `import FreshChild from "../components/FreshChild.tsx";

export default function Fresh() {
  return (
    <frame name="Fresh" w={420} h={220}>
      <text x={20} y={40} color="black" font="sans" >Version one</text>
      <FreshChild />
    </frame>
  );
}
`;

const FRESH_CHILD = `export default function FreshChild() {
  return <text x={20} y={100} color="blue" font="sans" >Child one</text>;
}
`;

const projects: string[] = [];
const pools: ExportPool[] = [];

/** Temp copy of `examples/basic`; `node_modules` is linked, never copied. */
function createProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-pool-"));
  projects.push(dir);
  cpSync(EXAMPLE, dir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes("node_modules"),
  });
  symlinkSync(path.join(EXAMPLE, "node_modules"), path.join(dir, "node_modules"), "dir");
  for (const [rel, source] of Object.entries(files)) {
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return dir;
}

function makePool(options: ExportPoolOptions = {}): ExportPool {
  const pool = new ExportPool(options);
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close().catch(() => undefined)));
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
}, TIMEOUT);

type Recorder = {
  controller: AbortController;
  sink: ExportSink;
  stderr: string[];
  files: string[];
};

function record(): Recorder {
  const controller = new AbortController();
  const stderr: string[] = [];
  const files: string[] = [];
  return {
    controller,
    stderr,
    files,
    sink: {
      stderr: (text) => stderr.push(text),
      file: (absolute) => files.push(absolute),
      signal: controller.signal,
    },
  };
}

function jobFor(root: string, overrides: Partial<ExportJob> = {}): ExportJob {
  return {
    root,
    pages: [],
    elements: [],
    split: "page",
    format: "svg",
    transparent: false,
    padding: 32,
    scale: 1,
    dark: false,
    output: path.join(root, "out"),
    outputBase: path.join(root, "base"),
    timeoutMs: 90_000,
    ...overrides,
  };
}

function outDir(root: string, name: string): string {
  return path.join(root, "out", name);
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the job to reject");
}

function projectStatus(pool: ExportPool, root: string) {
  return pool.status().projects.find((project) => project.root === realpathSync(root));
}

async function waitFor(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `ECONNREFUSED` proves the server's listener is gone. */
function connectionResult(port: number, timeoutMs = 2_000): Promise<string> {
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

/** The entry leaves `status()` before its server's close completes. */
async function waitForDisconnected(port: number, message: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if ((await connectionResult(port, 500)) !== "connected") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

/** `listeningPorts` reads procfs, so it only sees sockets on Linux. */
const CAN_LIST_PORTS = existsSync("/proc/net/tcp");

/**
 * TCP LISTEN ports owned by `pid`, resolved through its socket inodes. The
 * pool's export servers and Playwright's launch-server socket both live in
 * this process, which is exactly what an orphaned server would leak.
 */
function listeningPorts(pid: number): number[] {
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
      if (fields.length < 10 || fields[3] !== "0A") continue; // TCP_LISTEN
      if (!inodes.has(fields[9]!)) continue;
      const port = Number.parseInt(fields[1]!.split(":")[1]!, 16);
      if (Number.isInteger(port)) ports.add(port);
    }
  }
  return [...ports];
}

/**
 * Generated ids/counters only: tldraw shape UUIDs, tldraw's per-export React
 * id (`_export_<export>_<render>_`, which grows in a reused tab), and
 * Mermaid's export counter.
 */
function normalizeSvg(svg: string): string {
  return svg
    .replace(/solidraw-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID")
    .replace(/_export_\d+_+r_?[0-9a-z]+_+/g, "_export_N_")
    .replace(/_export_\d+_/g, "_export_N_")
    .replace(/solidraw-export-\d+-/g, "solidraw-export-N-");
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type DecodedPng = { width: number; height: number; pixels: Buffer };

/** Minimal 8-bit, non-interlaced PNG decoder (RGBA or RGB) for exact comparisons. */
function decodePng(bytes: Buffer): DecodedPng {
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new Error("not a PNG");
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG: depth ${bitDepth}, color ${colorType}, interlace ${interlace}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const base = y * (stride + 1);
    const filter = raw[base]!;
    const line = raw.subarray(base + 1, base + 1 + stride);
    const row = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? row[x - bpp]! : 0;
      const up = previous[x]!;
      const upLeft = x >= bpp ? previous[x - bpp]! : 0;
      let value = line[x]!;
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        value = (value + predictor) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`unsupported PNG filter ${filter}`);
      }
      row[x] = value;
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * bpp;
      const target = (y * width + x) * 4;
      pixels[target] = row[source]!;
      pixels[target + 1] = row[source + 1]!;
      pixels[target + 2] = row[source + 2]!;
      pixels[target + 3] = bpp === 4 ? row[source + 3]! : 255;
    }
    previous = row;
  }
  return { width, height, pixels };
}

function expectSamePng(a: string, b: string): void {
  const first = decodePng(readFileSync(a));
  const second = decodePng(readFileSync(b));
  expect([second.width, second.height]).toEqual([first.width, first.height]);
  if (!first.pixels.equals(second.pixels)) {
    let index = 0;
    while (index < first.pixels.length && first.pixels[index] === second.pixels[index]) index += 1;
    throw new Error(
      `${path.basename(a)} differs from ${path.basename(b)} at pixel ${index / 4} ` +
        `(${JSON.stringify([...first.pixels.subarray(index, index + 4)])} vs ` +
        `${JSON.stringify([...second.pixels.subarray(index, index + 4)])})`,
    );
  }
}

describe("ExportPool", () => {
  it(
    "reuses one warm tab and server for later jobs, with identical files",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "pages/stable.tsx": STABLE_PAGE });
      const pool = makePool();
      const first = record();
      const second = record();
      const third = record();
      const fourth = record();
      const one = outDir(project, "one");
      const two = outDir(project, "two");

      await pool.run(jobFor(project, { pages: ["stable"], format: "png", output: one }), first.sink);
      await pool.run(jobFor(project, { pages: ["stable"], format: "svg", output: one }), second.sink);
      await pool.run(jobFor(project, { pages: ["stable"], format: "png", output: two }), third.sink);
      await pool.run(jobFor(project, { pages: ["stable"], format: "svg", output: two }), fourth.sink);

      const status = pool.status();
      expect(status.browserPid).toEqual(expect.any(Number));
      expect(status.projects).toHaveLength(1);
      const warm = projectStatus(pool, project)!;
      expect(warm).toMatchObject({
        busy: false,
        queued: 0,
        loads: 4,
        serverStarts: 1,
        tabStarts: 1,
      });
      expect(warm.serverPort).toEqual(expect.any(Number));

      expect(first.files).toEqual([path.join(one, "stable.png")]);
      expect(second.files).toEqual([path.join(one, "stable.svg")]);
      expect(third.files).toEqual([path.join(two, "stable.png")]);
      expect(fourth.files).toEqual([path.join(two, "stable.svg")]);
      for (const recorder of [first, second, third, fourth]) {
        expect(recorder.stderr.join("")).toContain("solidraw: page stable (pages/stable.tsx) ready");
        expect(recorder.stderr.join("")).toContain("solidraw: wrote stable.");
      }

      expectSamePng(path.join(one, "stable.png"), path.join(two, "stable.png"));
      const firstSvg = normalizeSvg(readFileSync(path.join(one, "stable.svg"), "utf8"));
      const secondSvg = normalizeSvg(readFileSync(path.join(two, "stable.svg"), "utf8"));
      expect(secondSvg).toBe(firstSvg);
      expect(firstSvg).toContain("Stable heading");
    },
  );

  it(
    "exports edits immediately through the warm tab: page text, child component, and a new file",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({
        "pages/fresh.tsx": FRESH_PAGE,
        "components/FreshChild.tsx": FRESH_CHILD,
      });
      const pool = makePool();

      const run = async (page: string, name: string) => {
        const recorder = record();
        await pool.run(
          jobFor(project, { pages: [page], format: "svg", output: outDir(project, name) }),
          recorder.sink,
        );
        const file = path.join(outDir(project, name), `${page}.svg`);
        expect(recorder.files).toEqual([file]);
        return readFileSync(file, "utf8");
      };

      const initial = await run("fresh", "one");
      expect(initial).toContain("Version one");
      expect(initial).toContain("Child one");

      writeFileSync(path.join(project, "pages/fresh.tsx"), FRESH_PAGE.replace("Version one", "Version two"));
      const pageEdit = await run("fresh", "two");
      expect(pageEdit).toContain("Version two");
      expect(pageEdit).not.toContain("Version one");

      writeFileSync(path.join(project, "components/FreshChild.tsx"), FRESH_CHILD.replace("Child one", "Child two"));
      const childEdit = await run("fresh", "three");
      expect(childEdit).toContain("Child two");
      expect(childEdit).not.toContain("Child one");
      // The edits were absorbed by the warm tab: no server or tab replacement.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 1 });

      writeFileSync(
        path.join(project, "pages/added.tsx"),
        `export default function Added() {\n  return <text x={0} y={0} color="black" font="sans" >Added page</text>;\n}\n`,
      );
      const added = await run("added", "four");
      expect(added).toContain("Added page");
      // A new directory entry needs a fresh module graph and a fresh tab.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 2, tabStarts: 2 });
    },
  );

  it(
    "fails a broken page by name without retrying, and the next job succeeds",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({ "pages/broken.tsx": "export default function Broken( {\n" });
      const pool = makePool();
      const broken = record();
      const brokenOut = outDir(project, "broken");

      const error = await rejection(
        pool.run(jobFor(project, { pages: ["broken"], output: brokenOut }), broken.sink),
      );
      expect(error).toBeInstanceOf(ExportPageError);
      expect(error.message).toContain("page broken (pages/broken.tsx)");
      expect(broken.files).toEqual([]);
      expect(existsSync(brokenOut)).toBe(false);
      // A page error is never retried: exactly the one tab the job opened.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 1, loads: 0 });

      const good = record();
      const goodOut = outDir(project, "good");
      await pool.run(jobFor(project, { pages: ["welcome"], output: goodOut }), good.sink);
      expect(good.files).toEqual([path.join(goodOut, "welcome.svg")]);
      expect(readFileSync(path.join(goodOut, "welcome.svg"), "utf8")).toContain("Welcome page");
      // The poisoned tab was replaced on the next job; the server survived.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 2 });
    },
  );

  it(
    "keeps at most two warm projects, evicts the least-recently-used idle one, and keeps one Chromium",
    { timeout: TIMEOUT },
    async () => {
      const a = createProject();
      const b = createProject();
      const c = createProject();
      const pool = makePool();

      await pool.run(jobFor(a, { pages: ["welcome"], output: outDir(a, "one") }), record().sink);
      const pid = pool.status().browserPid!;
      const portA = projectStatus(pool, a)!.serverPort!;
      expect(portA).toEqual(expect.any(Number));

      await pool.run(jobFor(b, { pages: ["welcome"], output: outDir(b, "one") }), record().sink);
      expect(pool.status().projects).toHaveLength(2);
      expect(pool.status().browserPid).toBe(pid);

      // Touch A so B is the least recently used idle project.
      await pool.run(jobFor(a, { pages: ["welcome"], output: outDir(a, "two") }), record().sink);
      const portB = projectStatus(pool, b)!.serverPort!;

      const sizes = new Set<number>();
      const running = pool.run(
        jobFor(c, { pages: ["welcome"], output: outDir(c, "one") }),
        record().sink,
      );
      const timer = setInterval(() => {
        sizes.add(pool.status().projects.length);
      }, 10);
      await running;
      clearInterval(timer);
      sizes.add(pool.status().projects.length);

      const roots = pool.status().projects.map((project) => project.root);
      expect(roots).toContain(realpathSync(a));
      expect(roots).toContain(realpathSync(c));
      expect(roots).not.toContain(realpathSync(b));
      expect([...sizes].every((size) => size <= 2)).toBe(true);
      expect(pool.status().browserPid).toBe(pid);
      expect(pidAlive(pid)).toBe(true);

      expect(await connectionResult(portB)).toBe("ECONNREFUSED");
      expect(await connectionResult(portA)).toBe("connected");
      expect(projectStatus(pool, a)).toMatchObject({ serverStarts: 1, tabStarts: 1, loads: 2 });
      expect(projectStatus(pool, c)).toMatchObject({ serverStarts: 1, tabStarts: 1, loads: 1 });
    },
  );

  it(
    "serializes two concurrent jobs on one project and never runs an aborted queued job",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({
        "pages/stable.tsx": STABLE_PAGE,
        "pages/fresh.tsx": FRESH_PAGE,
        "components/FreshChild.tsx": FRESH_CHILD,
      });
      const pool = makePool();
      const stableOut = outDir(project, "stable");
      const freshOut = outDir(project, "fresh");
      const stable = record();
      const fresh = record();

      const stableJob = pool.run(
        jobFor(project, { pages: ["stable"], output: stableOut }),
        stable.sink,
      );
      const freshJob = pool.run(jobFor(project, { pages: ["fresh"], output: freshOut }), fresh.sink);
      await Promise.all([stableJob, freshJob]);

      expect(readFileSync(path.join(stableOut, "stable.svg"), "utf8")).toContain("Stable heading");
      expect(readFileSync(path.join(freshOut, "fresh.svg"), "utf8")).toContain("Version one");
      expect(projectStatus(pool, project)).toMatchObject({ loads: 2, tabStarts: 1, serverStarts: 1 });

      // Queued behind a cold, slow job: the abort must leave no output and no turn.
      const queueProject = createProject();
      const queuePool = makePool();
      const first = record();
      const second = record();
      const firstOut = outDir(queueProject, "first");
      const secondOut = outDir(queueProject, "second");
      const firstJob = queuePool.run(
        jobFor(queueProject, { pages: ["diagrams"], output: firstOut }),
        first.sink,
      );
      await waitFor(
        () => projectStatus(queuePool, queueProject)?.busy === true,
        60_000,
        "the first job never took the project",
      );
      const secondJob = queuePool.run(
        jobFor(queueProject, { pages: ["welcome"], output: secondOut }),
        second.sink,
      );
      await waitFor(
        () => projectStatus(queuePool, queueProject)?.queued === 1,
        60_000,
        "the second job never queued behind the first",
      );
      second.controller.abort();
      await expect(secondJob).resolves.toBeUndefined();
      await firstJob;

      expect(second.files).toEqual([]);
      expect(existsSync(secondOut)).toBe(false);
      expect(second.stderr).toEqual([]);
      expect(first.files).toEqual([path.join(firstOut, "diagrams.svg")]);
      expect(projectStatus(queuePool, queueProject)).toMatchObject({ queued: 0, loads: 1 });

      // The aborted waiter left no mark on the project: the next job works.
      const third = record();
      const thirdOut = outDir(queueProject, "third");
      await queuePool.run(jobFor(queueProject, { pages: ["welcome"], output: thirdOut }), third.sink);
      expect(third.files).toEqual([path.join(thirdOut, "welcome.svg")]);
      expect(readFileSync(path.join(thirdOut, "welcome.svg"), "utf8")).toContain("Welcome page");
      expect(projectStatus(queuePool, queueProject)).toMatchObject({ tabStarts: 1, serverStarts: 1 });
    },
  );

  it(
    "retries an infra failure once on a fresh tab before any file exists",
    { timeout: TIMEOUT },
    async () => {
      const opened: string[] = [];
      const browserPids: Array<number | null> = [];
      let first = true;
      const pool = makePool({
        onTabOpened: async (page) => {
          opened.push(page.url());
          browserPids.push(pool.status().browserPid);
          if (first) {
            first = false;
            await page.close();
          }
        },
      });
      const project = createProject({ "pages/stable.tsx": STABLE_PAGE });
      const recorder = record();
      const out = outDir(project, "one");

      await pool.run(jobFor(project, { pages: ["stable"], output: out }), recorder.sink);

      expect(opened).toHaveLength(2);
      expect(recorder.files).toEqual([path.join(out, "stable.svg")]);
      expect(readFileSync(path.join(out, "stable.svg"), "utf8")).toContain("Stable heading");
      // Two tab attempts, one server: the failure came from the tab.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 2, loads: 1 });
      // A closed tab is tab-level evidence: the shared Chromium survives.
      expect(browserPids[1]).toBe(browserPids[0]);
      expect(pool.status().browserPid).toBe(browserPids[0]);
    },
  );

  it("reports a browser-level failure without Playwright's operation chain", () => {
    const chained = new Error("browserContext.newPage: page.close: page.evaluate: Browser closed");
    expect(readableBrowserError(chained)).toBe("Browser closed");
    expect(readableBrowserError(new Error("something else"))).toBe("something else");
  });

  it(
    "closes while a job runs: the job ends and no browser or server process remains",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      const pool = makePool();
      const recorder = record();
      const running = pool.run(
        jobFor(project, { pages: ["diagrams"], output: outDir(project, "one") }),
        recorder.sink,
      );
      await waitFor(() => {
        const status = pool.status();
        const project_ = status.projects[0];
        return (
          status.browserPid !== null &&
          project_?.busy === true &&
          typeof project_.serverPort === "number"
        );
      }, 60_000, "the pool never reached a running job");
      const pid = pool.status().browserPid!;
      const port = projectStatus(pool, project)!.serverPort!;
      expect(pidAlive(pid)).toBe(true);

      const queued = record();
      const queuedOut = outDir(project, "queued");
      const waiting = pool.run(jobFor(project, { pages: ["welcome"], output: queuedOut }), queued.sink);
      await waitFor(
        () => projectStatus(pool, project)?.queued === 1,
        60_000,
        "the second job never queued behind the running one",
      );

      const closing = pool.close();
      await expect(running).resolves.toBeUndefined();
      await expect(waiting).resolves.toBeUndefined();
      await closing;
      await pool.close();

      expect(queued.files).toEqual([]);
      expect(existsSync(queuedOut)).toBe(false);
      await waitFor(() => !pidAlive(pid), 15_000, `the Chromium process ${pid} is still alive`);
      expect(await connectionResult(port)).toBe("ECONNREFUSED");
      expect(pool.status()).toEqual({ browserPid: null, projects: [] });

      const afterClose = record();
      const error = await rejection(
        pool.run(jobFor(project, { pages: ["welcome"] }), afterClose.sink),
      );
      expect(error).toBeInstanceOf(ExportInfraError);
      expect(error.message).toBe("solidraw: the export pool is closed");
      expect(afterClose.files).toEqual([]);
    },
  );

  it(
    "closes an idle project after the configured timeout while the pool and Chromium live on",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      const pool = makePool({ idleTimeoutMs: 200 });
      await pool.run(jobFor(project, { pages: ["welcome"], output: outDir(project, "one") }), record().sink);
      const pid = pool.status().browserPid!;
      const port = projectStatus(pool, project)!.serverPort!;
      expect(port).toEqual(expect.any(Number));

      await waitFor(
        () => pool.status().projects.length === 0,
        15_000,
        "the idle project was never evicted",
      );
      await waitForDisconnected(port, "the idle project's server is still listening");
      expect(pool.status().browserPid).toBe(pid);
      expect(pidAlive(pid)).toBe(true);

      // The pool still serves a new job, relaunching just the project's server and tab.
      const again = record();
      await pool.run(jobFor(project, { pages: ["welcome"], output: outDir(project, "two") }), again.sink);
      expect(again.files).toEqual([path.join(outDir(project, "two"), "welcome.svg")]);
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 1 });
      expect(pool.status().browserPid).toBe(pid);
    },
  );

  it(
    "routes a reused warm tab's console errors to the job that owns it",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject({
        "pages/noisy.tsx": `export default function Noisy() {
  console.error("T4 marker");
  return <text x={0} y={0} color="black" font="sans" >Noisy page</text>;
}
`,
      });
      const pool = makePool();
      const first = record();
      await pool.run(jobFor(project, { pages: ["welcome"], output: outDir(project, "one") }), first.sink);
      const firstAfterJob = [...first.stderr];

      const second = record();
      await pool.run(jobFor(project, { pages: ["noisy"], output: outDir(project, "two") }), second.sink);

      expect(second.files).toEqual([path.join(outDir(project, "two"), "noisy.svg")]);
      expect(
        second.stderr.join(""),
        "the owning job's sink receives the page console error",
      ).toContain("solidraw: page noisy (pages/noisy.tsx) console error: T4 marker");
      expect(firstAfterJob.join("")).not.toContain("T4 marker");
      expect(first.stderr, "the finished job's sink must not keep receiving lines").toEqual(firstAfterJob);
      // The tab was reused, not recreated.
      expect(projectStatus(pool, project)).toMatchObject({ tabStarts: 1, serverStarts: 1, loads: 2 });
    },
  );

  it(
    "relaunches Chromium after a crash and keeps the project usable",
    { timeout: TIMEOUT },
    async () => {
      const project = createProject();
      const pool = makePool();
      await pool.run(jobFor(project, { pages: ["welcome"], output: outDir(project, "one") }), record().sink);
      const crashed = pool.status().browserPid!;
      process.kill(crashed, "SIGKILL");
      await waitFor(() => !pidAlive(crashed), 15_000, `the Chromium process ${crashed} did not die`);

      const second = record();
      await pool.run(jobFor(project, { pages: ["welcome"], output: outDir(project, "two") }), second.sink);
      expect(second.files).toEqual([path.join(outDir(project, "two"), "welcome.svg")]);
      const relaunched = pool.status().browserPid;
      expect(relaunched).toEqual(expect.any(Number));
      expect(relaunched).not.toBe(crashed);
      expect(pidAlive(relaunched!)).toBe(true);
      // The export server survived; only the dead browser and its tab were replaced.
      expect(projectStatus(pool, project)).toMatchObject({ serverStarts: 1, tabStarts: 2, loads: 1 });
    },
  );

  it(
    "reserves an admitted project under a one-project cap and leaks nothing on close",
    { timeout: TIMEOUT },
    async () => {
      const a = createProject();
      const b = createProject();
      const pool = makePool({ maxProjects: 1 });
      const baseline = new Set(listeningPorts(process.pid));
      const runs = [
        { root: a, output: outDir(a, "one"), recorder: record() },
        { root: b, output: outDir(b, "one"), recorder: record() },
        { root: a, output: outDir(a, "two"), recorder: record() },
      ];
      let maxProjects = 0;
      let maxListeners = 0;
      const poll = setInterval(() => {
        maxProjects = Math.max(maxProjects, pool.status().projects.length);
        maxListeners = Math.max(
          maxListeners,
          listeningPorts(process.pid).filter((port) => !baseline.has(port)).length,
        );
      }, 10);
      try {
        await Promise.all(
          runs.map((run) =>
            pool.run(jobFor(run.root, { pages: ["welcome"], output: run.output }), run.recorder.sink),
          ),
        );
      } finally {
        clearInterval(poll);
      }

      for (const run of runs) {
        expect(run.recorder.files).toEqual([path.join(run.output, "welcome.svg")]);
        expect(existsSync(path.join(run.output, "welcome.svg"))).toBe(true);
      }
      expect(maxProjects).toBe(1);
      // Playwright's launch-server socket plus, at most, one project's server.
      expect(maxListeners).toBeLessThanOrEqual(2);
      expect(pool.status().projects).toHaveLength(1);
      const live = listeningPorts(process.pid).filter((port) => !baseline.has(port));
      if (CAN_LIST_PORTS) {
        expect(live, "one warm project's server plus Playwright's launch server").toHaveLength(2);
      }
      const pid = pool.status().browserPid!;
      expect(pidAlive(pid)).toBe(true);

      await pool.close();
      await waitFor(() => !pidAlive(pid), 15_000, `the Chromium process ${pid} is still alive`);
      expect(pool.status()).toEqual({ browserPid: null, projects: [] });
      expect(
        listeningPorts(process.pid).filter((port) => !baseline.has(port)),
        "no export server or launch server may survive close",
      ).toEqual([]);
    },
  );
});
