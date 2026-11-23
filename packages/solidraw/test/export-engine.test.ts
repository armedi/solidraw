import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExportInfraError,
  ExportPageError,
  runExportJob,
  type AcquireSession,
  type BridgeImage,
  type ExportSink,
  type ExportSession,
} from "../src/export-engine.ts";
import type { ExportJob } from "../src/export-job.ts";
import type { ExportElement, PageInfo } from "../src/export-plan.ts";

const projects: string[] = [];

function createProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "solidraw-export-engine-"));
  projects.push(dir);
  const pages = path.join(dir, "pages");
  mkdirSync(pages);
  writeFileSync(path.join(pages, "_meta.ts"), 'export default { order: ["home", "about"] };\n');
  writeFileSync(
    path.join(pages, "home.tsx"),
    'export const name = "Home";\nexport default function Home() {\n  return null;\n}\n',
  );
  writeFileSync(
    path.join(pages, "about.tsx"),
    'export const name = "About";\nexport default function About() {\n  return null;\n}\n',
  );
  return dir;
}

afterEach(() => {
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function element(key: string, id: string | null = null): ExportElement {
  return { key, elementId: id, parentKey: null, topLevel: true, type: "geo" };
}

const IMAGE: BridgeImage = { base64: Buffer.from("image-bytes").toString("base64"), width: 2, height: 3 };

class FakeSession implements ExportSession {
  readonly loads: string[] = [];
  readonly exports: string[][] = [];
  readonly callSignals: AbortSignal[] = [];
  readonly inventories: ReadonlyMap<string, ExportElement[]>;
  poisoned = false;
  loadHook: ((page: PageInfo, signal: AbortSignal) => Promise<ExportElement[]> | ExportElement[]) | null = null;
  exportHook: ((keys: string[], signal: AbortSignal) => Promise<BridgeImage> | BridgeImage) | null = null;

  constructor(inventories: ReadonlyMap<string, ExportElement[]>) {
    this.inventories = inventories;
  }

  async loadPage(page: PageInfo, signal: AbortSignal): Promise<ExportElement[]> {
    this.loads.push(page.modulePath);
    this.callSignals.push(signal);
    if (this.loadHook) return await this.loadHook(page, signal);
    return this.inventories.get(page.modulePath) ?? [];
  }

  async exportImage(keys: string[], _options: unknown, signal: AbortSignal): Promise<BridgeImage> {
    this.exports.push([...keys]);
    this.callSignals.push(signal);
    if (this.exportHook) return await this.exportHook(keys, signal);
    return IMAGE;
  }
}

type SinkRecorder = {
  sink: ExportSink;
  controller: AbortController;
  stderr: string[];
  files: string[];
  fileExisted: boolean[];
};

function makeSink(): SinkRecorder {
  const controller = new AbortController();
  const stderr: string[] = [];
  const files: string[] = [];
  const fileExisted: boolean[] = [];
  return {
    controller,
    stderr,
    files,
    fileExisted,
    sink: {
      stderr: (text) => stderr.push(text),
      file: (absolute) => {
        files.push(absolute);
        fileExisted.push(existsSync(absolute));
      },
      signal: controller.signal,
    },
  };
}

type AcquireRecorder = {
  acquire: AcquireSession;
  calls: number;
  releases: number;
};

function acquireWith(session: ExportSession): AcquireRecorder {
  const recorder: AcquireRecorder = {
    calls: 0,
    releases: 0,
    acquire: async () => {
      recorder.calls += 1;
      return {
        session,
        release: async () => {
          recorder.releases += 1;
        },
      };
    },
  };
  return recorder;
}

function job(project: string, overrides: Partial<ExportJob> = {}): ExportJob {
  return {
    root: project,
    pages: [],
    elements: [],
    split: "page",
    format: "png",
    transparent: false,
    padding: 32,
    scale: 1,
    dark: false,
    output: path.join(project, "out"),
    outputBase: path.join(project, "base"),
    timeoutMs: 5_000,
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the job to reject");
}

const HOME_AND_ABOUT = new Map([
  ["pages/home.tsx", [element("home#1", "a")]],
  ["pages/about.tsx", [element("about#1", "b")]],
]);

describe("runExportJob: control flow", () => {
  it("loads once for a single-page job, exports in inventory order, and reports each written file", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    const acquired = acquireWith(session);
    const { sink, stderr, files, fileExisted } = makeSink();

    await runExportJob(job(project), sink, acquired.acquire);

    expect(acquired.calls).toBe(1);
    expect(acquired.releases).toBe(1);
    expect(session.loads).toEqual(["pages/home.tsx"]);
    expect(session.exports).toEqual([["home#1"]]);
    expect(files).toEqual([path.join(project, "out", "home.png")]);
    expect(fileExisted).toEqual([true]);
    expect(readFileSync(files[0]!).toString()).toBe("image-bytes");
    expect(stderr).toEqual([
      "solidraw: page home (pages/home.tsx) ready (1 elements)\n",
      `solidraw: exporting 1 image to ${path.join(project, "out")}\n`,
      "solidraw: wrote home.png (2x3)\n",
    ]);
  });

  it("re-loads a unit's page when the inventory pass left the tab elsewhere", async () => {
    const project = createProject();
    const session = new FakeSession(HOME_AND_ABOUT);
    const acquired = acquireWith(session);
    const { sink, stderr, files } = makeSink();

    await runExportJob(job(project, { pages: ["home", "about"] }), sink, acquired.acquire);

    expect(session.loads).toEqual([
      "pages/home.tsx",
      "pages/about.tsx",
      "pages/home.tsx",
      "pages/about.tsx",
    ]);
    expect(session.exports).toEqual([["home#1"], ["about#1"]]);
    expect(files).toEqual([path.join(project, "out", "home.png"), path.join(project, "out", "about.png")]);
    expect(stderr).toEqual([
      "solidraw: page home (pages/home.tsx) ready (1 elements)\n",
      "solidraw: page about (pages/about.tsx) ready (1 elements)\n",
      `solidraw: exporting 2 images to ${path.join(project, "out")}\n`,
      "solidraw: wrote home.png (2x3)\n",
      "solidraw: wrote about.png (2x3)\n",
    ]);
  });

  it("creates the default run directory below outputBase when -o is absent", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    const acquired = acquireWith(session);
    const { sink, files } = makeSink();

    await runExportJob(job(project, { output: undefined, outputBase: path.join(project, "base") }), sink, acquired.acquire);

    const expected = path.join(project, "base", "solidraw-export");
    expect(path.dirname(path.dirname(files[0]!))).toBe(expected);
    expect(path.basename(path.dirname(files[0]!)).startsWith("run-")).toBe(true);
    expect(existsSync(files[0]!)).toBe(true);
  });

  it("verifies every planned key after a re-load before encoding", async () => {
    const project = createProject();
    const session = new FakeSession(HOME_AND_ABOUT);
    let homeLoads = 0;
    session.loadHook = (page) => {
      if (page.modulePath !== "pages/home.tsx") return HOME_AND_ABOUT.get(page.modulePath)!;
      homeLoads += 1;
      return homeLoads === 1 ? HOME_AND_ABOUT.get(page.modulePath)! : [];
    };
    const acquired = acquireWith(session);
    const { sink, files } = makeSink();

    const error = await failure(runExportJob(job(project, { pages: ["home", "about"] }), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toBe(
      "solidraw: page home (pages/home.tsx): scene changed: element home#1 is no longer on page pages/home.tsx",
    );
    expect(session.exports).toEqual([]);
    expect(files).toEqual([]);
    expect(acquired.releases).toBe(1);
  });

  it("reports an empty image as a page error and writes nothing for it", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    session.exportHook = () => ({ base64: "", width: 0, height: 0 });
    const acquired = acquireWith(session);
    const { sink, files } = makeSink();

    const error = await failure(runExportJob(job(project), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toBe("solidraw: page home (pages/home.tsx): home produced an empty image");
    expect(files).toEqual([]);
  });
});

describe("runExportJob: selection and -o errors before acquire", () => {
  it("resolves the selection before asking for a session", async () => {
    const project = createProject();
    const session = new FakeSession(new Map());
    const acquired = acquireWith(session);
    const { sink, stderr, files } = makeSink();

    const error = await failure(runExportJob(job(project, { pages: ["nope"] }), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toBe('solidraw: page "nope" not found Try: home, about');
    expect(acquired.calls).toBe(0);
    expect(files).toEqual([]);
    expect(stderr).toEqual([]);
    expect(existsSync(path.join(project, "out"))).toBe(false);
  });

  it("rejects a -o that is not a directory before acquire", async () => {
    const project = createProject();
    const file = path.join(project, "not-a-dir");
    writeFileSync(file, "x");
    const acquired = acquireWith(new FakeSession(new Map()));
    const { sink } = makeSink();

    const error = await failure(runExportJob(job(project, { output: file }), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toBe(`solidraw: --output is not a directory: ${file}`);
    expect(acquired.calls).toBe(0);
  });

  it("types element selection errors from the plan as page errors", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    const acquired = acquireWith(session);
    const { sink, files } = makeSink();

    const error = await failure(runExportJob(job(project, { elements: ["home#missing"] }), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toContain('element "missing" not found on page "home"');
    expect(files).toEqual([]);
  });
});

describe("runExportJob: cancellation", () => {
  it("resolves without writing when the job is already aborted", async () => {
    const project = createProject();
    const acquired = acquireWith(new FakeSession(HOME_AND_ABOUT));
    const { sink, controller, stderr, files } = makeSink();
    controller.abort();

    await expect(runExportJob(job(project), sink, acquired.acquire)).resolves.toBeUndefined();

    expect(acquired.calls).toBe(0);
    expect(files).toEqual([]);
    expect(stderr).toEqual([]);
  });

  it("writes nothing when the signal aborts while an image is being produced", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    const acquired = acquireWith(session);
    const { sink, controller, files } = makeSink();
    session.exportHook = () => {
      controller.abort();
      return IMAGE;
    };

    await expect(runExportJob(job(project), sink, acquired.acquire)).resolves.toBeUndefined();

    expect(session.exports).toEqual([["home#1"]]);
    expect(files).toEqual([]);
    expect(acquired.releases).toBe(1);
  });

  it("poisons the call signal and reports an infra timeout with today's message", async () => {
    const project = createProject();
    const session = new FakeSession(new Map());
    let callSignal: AbortSignal | null = null;
    session.loadHook = (_page, signal) => {
      callSignal = signal;
      return new Promise<ExportElement[]>(() => undefined);
    };
    const acquired = acquireWith(session);
    const { sink } = makeSink();

    const error = await failure(runExportJob(job(project, { timeoutMs: 25 }), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportInfraError);
    expect(error.message).toBe(
      "solidraw: page home (pages/home.tsx): page home (pages/home.tsx) did not become ready within 25ms",
    );
    expect((callSignal as AbortSignal | null)?.aborted).toBe(true);
  });
});

describe("runExportJob: error typing", () => {
  it("keeps a session's page error typed and releases the session", async () => {
    const project = createProject();
    const session = new FakeSession(new Map());
    session.loadHook = () => {
      throw new ExportPageError("page pages/home.tsx failed to render: boom");
    };
    const acquired = acquireWith(session);
    const { sink } = makeSink();

    const error = await failure(runExportJob(job(project), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportPageError);
    expect(error.message).toBe("solidraw: page pages/home.tsx failed to render: boom");
    expect(acquired.releases).toBe(1);
  });

  it("turns an untyped browser failure into an infra error", async () => {
    const project = createProject();
    const session = new FakeSession(new Map());
    session.loadHook = () => {
      throw new Error("Target page, context or browser has been closed");
    };
    const acquired = acquireWith(session);
    const { sink } = makeSink();

    const error = await failure(runExportJob(job(project), sink, acquired.acquire));

    expect(error).toBeInstanceOf(ExportInfraError);
    expect(error.message).toBe("solidraw: Target page, context or browser has been closed");
  });

  it("types an untyped export failure as infra but keeps page-reported failures as page errors", async () => {
    const project = createProject();
    const session = new FakeSession(new Map([["pages/home.tsx", [element("home#1", "a")]]]));
    const acquired = acquireWith(session);
    const { sink } = makeSink();

    session.exportHook = () => {
      throw new Error("Protocol error (Runtime.callFunctionOn): target closed");
    };
    expect(await failure(runExportJob(job(project), sink, acquired.acquire))).toBeInstanceOf(ExportInfraError);

    session.exportHook = () => {
      throw new ExportPageError("page home (pages/home.tsx): scene changed: element home#1 is gone");
    };
    expect(await failure(runExportJob(job(project), sink, acquired.acquire))).toBeInstanceOf(ExportPageError);
  });
});
