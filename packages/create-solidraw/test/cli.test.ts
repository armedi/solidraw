import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const { cancelMock } = vi.hoisted(() => ({ cancelMock: vi.fn() }));

vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return { ...actual, cancel: cancelMock };
});
import { CliError, HELP } from "../src/args.ts";
import { runCli } from "../src/index.ts";
import { CancelledError } from "../src/init.ts";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

function harness(init = vi.fn().mockResolvedValue(undefined)) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    init,
    run: (argv: string[]) =>
      runCli(argv, {
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        init,
      }),
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

describe("runCli output", () => {
  it("prints the version for -v, -V and --version and runs nothing", async () => {
    for (const flag of ["-v", "-V", "--version"]) {
      const h = harness();
      await expect(h.run([flag])).resolves.toBe(0);
      expect(h.stdout(), flag).toBe(`${pkg.version}\n`);
      expect(h.stderr(), flag).toBe("");
      expect(h.init, flag).not.toHaveBeenCalled();
    }
  });

  it("prints help for -h and --help and runs nothing", async () => {
    for (const flag of ["-h", "--help"]) {
      const h = harness();
      await expect(h.run([flag])).resolves.toBe(0);
      expect(h.stdout()).toBe(HELP);
      expect(h.stderr()).toBe("");
      expect(h.init).not.toHaveBeenCalled();
    }
  });

  it("reports a usage error on stderr and exits 1 without scaffolding", async () => {
    const h = harness();
    await expect(h.run(["--nope"])).resolves.toBe(1);
    expect(h.stdout()).toBe("");
    expect(h.stderr()).toContain("create-solidraw: unknown option '--nope'");
    expect(h.stderr()).toContain("create-solidraw --help");
    expect(h.init).not.toHaveBeenCalled();
  });

  it("exits 0 after a successful scaffold", async () => {
    const h = harness();
    await expect(h.run(["my-app", "--no-interactive", "--no-immediate"])).resolves.toBe(0);
    expect(h.init).toHaveBeenCalledWith({
      dir: "my-app",
      scratch: undefined,
      overwrite: undefined,
      immediate: false,
      interactive: false,
    });
  });

  it("exits 1 on cancel without printing anything else", async () => {
    const h = harness(vi.fn().mockRejectedValue(new CancelledError()));
    await expect(h.run(["my-app"])).resolves.toBe(1);
    expect(h.stdout()).toBe("");
    expect(h.stderr()).toBe("");
  });

  it("propagates a non-cancel failure to the caller", async () => {
    const failure = new CliError("create-solidraw: boom");
    const h = harness(vi.fn().mockRejectedValue(failure));
    await expect(h.run(["my-app"])).rejects.toBe(failure);
  });

  it("turns Ctrl+C outside a prompt into exit 1, not the default signal exit", async () => {
    // Hold the scaffold step open so the handler is installed when SIGINT fires.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness(vi.fn().mockReturnValue(held));
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    cancelMock.mockClear();

    const running = h.run(["my-app"]);
    await Promise.resolve();
    await Promise.resolve();

    expect(() => process.emit("SIGINT", "SIGINT")).toThrow("process.exit(1)");
    expect(cancelMock).toHaveBeenCalledWith("Operation cancelled");
    expect(exit).toHaveBeenCalledWith(1);

    release();
    await expect(running).resolves.toBe(0);
    // The listener is removed once the run settles.
    expect(process.listenerCount("SIGINT")).toBe(0);
  });
});
