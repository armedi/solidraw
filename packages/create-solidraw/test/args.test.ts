import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CliError, HELP, parseCreateArgs } from "../src/args.ts";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

function failure(argv: string[]): CliError {
  try {
    parseCreateArgs(argv);
  } catch (error) {
    if (error instanceof CliError) return error;
    throw error;
  }
  throw new Error(`${JSON.stringify(argv)} should have failed`);
}

const allUnset = {
  dir: undefined,
  scratch: undefined,
  overwrite: undefined,
  immediate: undefined,
  interactive: undefined,
};

describe("help and version", () => {
  it("resolves --help and -h to help", () => {
    for (const argv of [["--help"], ["-h"]]) {
      expect(parseCreateArgs(argv)).toEqual({ kind: "help" });
    }
  });

  it("resolves --version, -v, and -V to version", () => {
    for (const argv of [["--version"], ["-v"], ["-V"]]) {
      expect(parseCreateArgs(argv)).toEqual({ kind: "version" });
    }
  });

  it("accepts the alias after a directory, after other flags, and inside a short group", () => {
    expect(parseCreateArgs(["my-app", "-V"])).toEqual({ kind: "version" });
    expect(parseCreateArgs(["--overwrite", "-v", "my-app"])).toEqual({ kind: "version" });
    expect(parseCreateArgs(["-iV"])).toEqual({ kind: "version" });
  });

  it("lets help win over version and over extra positionals", () => {
    expect(parseCreateArgs(["-v", "-h"])).toEqual({ kind: "help" });
    expect(parseCreateArgs(["a", "b", "--help"])).toEqual({ kind: "help" });
  });

  it("keeps `-V` a positional after the `--` terminator", () => {
    expect(parseCreateArgs(["--", "-V"])).toEqual({ kind: "init", args: { ...allUnset, dir: "-V" } });
  });

  it("documents the version flag as -v, --version but not -V", () => {
    expect(HELP).toContain("-v, --version");
    expect(HELP).toContain("-h, --help");
    expect(HELP).not.toMatch(/-V\b/);
  });

  it("prints a concise help without the solidraw agent nudge", () => {
    expect(HELP).toContain("Usage: create-solidraw [dir] [options]");
    expect(HELP).not.toContain("npx solidraw skill");
    expect(HELP).not.toContain("Agents:");
  });

  it("exposes the package version the flag reports", () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("init arguments", () => {
  it("leaves dir and every flag undefined when omitted", () => {
    expect(parseCreateArgs([])).toEqual({ kind: "init", args: allUnset });
  });

  it("takes the directory before or after flags", () => {
    expect(parseCreateArgs(["my-app"])).toMatchObject({ args: { dir: "my-app" } });
    expect(parseCreateArgs(["--overwrite", "my-app"])).toMatchObject({ args: { dir: "my-app", overwrite: true } });
    expect(parseCreateArgs(["my-app", "--no-immediate"])).toMatchObject({
      args: { dir: "my-app", immediate: false },
    });
  });

  it("treats words after -- as positional", () => {
    expect(parseCreateArgs(["--", "--overwrite"])).toEqual({
      kind: "init",
      args: { ...allUnset, dir: "--overwrite" },
    });
  });

  it("lets the last of two opposite flags win", () => {
    const overwrite = (argv: string[]) => parseCreateArgs(argv).args.overwrite;
    expect(overwrite(["--overwrite"])).toBe(true);
    expect(overwrite(["--no-overwrite"])).toBe(false);
    expect(overwrite(["--overwrite", "--no-overwrite"])).toBe(false);
    expect(overwrite(["--no-overwrite", "--overwrite"])).toBe(true);

    const immediate = (argv: string[]) => parseCreateArgs(argv).args.immediate;
    expect(immediate(["--immediate"])).toBe(true);
    expect(immediate(["--no-immediate"])).toBe(false);
    expect(immediate(["--immediate", "--no-immediate"])).toBe(false);
    expect(immediate(["--no-immediate", "--immediate"])).toBe(true);

    const interactive = (argv: string[]) => parseCreateArgs(argv).args.interactive;
    expect(interactive(["-i"])).toBe(true);
    expect(interactive(["--interactive"])).toBe(true);
    expect(interactive(["--no-interactive"])).toBe(false);
    expect(interactive(["-i", "--no-interactive"])).toBe(false);
    expect(interactive(["--no-interactive", "--interactive"])).toBe(true);
    expect(interactive(["--no-interactive", "-i"])).toBe(true);
  });

  it("keeps omitted flags undefined while others are set", () => {
    expect(parseCreateArgs(["my-app", "--overwrite"])).toEqual({
      kind: "init",
      args: { dir: "my-app", scratch: undefined, overwrite: true, immediate: undefined, interactive: undefined },
    });
    expect(parseCreateArgs(["--immediate", "my-app"])).toEqual({
      kind: "init",
      args: { dir: "my-app", scratch: undefined, overwrite: undefined, immediate: true, interactive: undefined },
    });
  });

  it("combines flags in any order", () => {
    expect(parseCreateArgs(["--overwrite", "my-app", "--no-immediate", "-i"])).toEqual({
      kind: "init",
      args: { dir: "my-app", scratch: undefined, overwrite: true, immediate: false, interactive: true },
    });
  });

  it("parses --scratch as a boolean target selector", () => {
    expect(parseCreateArgs(["--scratch"])).toEqual({
      kind: "init",
      args: { ...allUnset, scratch: true },
    });
    expect(parseCreateArgs(["--scratch", "--no-interactive", "--overwrite"])).toEqual({
      kind: "init",
      args: { ...allUnset, scratch: true, overwrite: true, interactive: false },
    });
    // A word after `--` is still a positional, even when it looks like the flag.
    expect(parseCreateArgs(["--", "--scratch"])).toEqual({
      kind: "init",
      args: { ...allUnset, dir: "--scratch" },
    });
  });

  it("rejects --scratch together with a target directory", () => {
    for (const argv of [
      ["--scratch", "my-app"],
      ["my-app", "--scratch"],
      ["--scratch", "."],
    ]) {
      expect(failure(argv).message).toContain("--scratch cannot be combined with a target directory");
    }
  });
});

describe("argument errors", () => {
  it("rejects unknown long and short options with the flag named", () => {
    expect(failure(["--nope"]).message).toBe("create-solidraw: unknown option '--nope'");
    expect(failure(["-x"]).message).toBe("create-solidraw: unknown option '-x'");
    expect(failure(["--port", "3000"]).message).toBe("create-solidraw: unknown option '--port'");
    expect(failure(["my-app", "--nope"]).message).toBe("create-solidraw: unknown option '--nope'");
    expect(failure(["-ix"]).message).toBe("create-solidraw: unknown option '-x'");
  });

  it("rejects negations of flags that have no --no- form", () => {
    expect(failure(["--no-help"]).message).toBe("create-solidraw: unknown option '--no-help'");
    expect(failure(["--no-version"]).message).toBe("create-solidraw: unknown option '--no-version'");
    expect(failure(["--V"]).message).toBe("create-solidraw: unknown option '--V'");
    expect(failure(["--no-nope"]).message).toBe("create-solidraw: unknown option '--no-nope'");
  });

  it("rejects a value given to a boolean flag", () => {
    expect(failure(["--overwrite=1"]).message).toBe("create-solidraw: option '--overwrite' does not take a value");
    expect(failure(["--immediate=true"]).message).toBe("create-solidraw: option '--immediate' does not take a value");
  });

  it("rejects more than one positional argument", () => {
    const error = failure(["a", "b"]);
    expect(error.message).toContain("expected at most one target directory");
    expect(error.message).toContain('"a" "b"');
  });
});
