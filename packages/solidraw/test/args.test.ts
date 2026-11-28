import { Command, CommanderError } from "commander";
import { describe, expect, it } from "vitest";
import { AGENT_NUDGE, buildProgram, type CliArgs, type ExportArgs, type InitArgs, type OpenArgs } from "../src/args.ts";

/** A parsed run: the dispatched args, the captured streams, and Commander's exit. */
type Run = {
  args?: CliArgs;
  stdout: string;
  stderr: string;
  exitCode?: number;
  errorCode?: string;
};

/**
 * Run the real program with captured output. `configure` is applied while the
 * root command is built, because Commander copies exit/output settings to a
 * subcommand only when it is created; applying them after the fact would leave
 * subcommand errors calling `process.exit()` on vitest.
 */
function run(argv: string[]): Run {
  const out: string[] = [];
  const err: string[] = [];
  let args: CliArgs | undefined;
  const capture = (value: CliArgs) => {
    args = value;
  };
  const program = buildProgram(
    "9.9.9-test",
    {
      init: capture,
      open: capture,
      export: capture,
      skill: () => capture({ command: "skill" }),
    },
    (root: Command) =>
      root.exitOverride().configureOutput({
        writeOut: (s) => out.push(s),
        writeErr: (s) => err.push(s),
        getOutHelpWidth: () => 200,
        getErrHelpWidth: () => 200,
      }),
  );

  let errorCode: string | undefined;
  let exitCode: number | undefined;
  try {
    program.parse(argv, { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    errorCode = error.code;
    exitCode = error.exitCode;
  }
  return { args, stdout: out.join(""), stderr: err.join(""), errorCode, exitCode };
}

/** Parse expecting success. */
function parse(argv: string[]): CliArgs {
  const result = run(argv);
  if (result.errorCode !== undefined) {
    throw new Error(`${argv.join(" ")} failed: ${result.errorCode}\n${result.stderr}${result.stdout}`);
  }
  if (result.args === undefined) throw new Error(`${argv.join(" ")} dispatched nothing`);
  return result.args;
}

/** Run expecting a Commander failure; returns its stderr. */
function failure(argv: string[]): { stderr: string; stdout: string; errorCode: string } {
  const result = run(argv);
  if (result.errorCode === undefined) {
    throw new Error(`${argv.join(" ")} should have failed, got ${JSON.stringify(result.args)}`);
  }
  return { stderr: result.stderr, stdout: result.stdout, errorCode: result.errorCode };
}

const openDefaults = { command: "open", dir: ".", port: undefined, host: undefined, open: true };
const exportDefaults = {
  command: "export",
  dir: ".",
  pages: [],
  elements: [],
  split: "page",
  format: "png",
  output: undefined,
  name: undefined,
  transparent: false,
  padding: 32,
  scale: 1,
  dark: false,
  daemon: true,
};

function open(argv: string[]): OpenArgs {
  const args = parse(argv);
  if (args.command !== "open") throw new Error(`expected open, got ${args.command}`);
  return args;
}

function exportArgs(argv: string[]): ExportArgs {
  const args = parse(argv);
  if (args.command !== "export") throw new Error(`expected export, got ${args.command}`);
  return args;
}

function init(argv: string[]): InitArgs {
  const args = parse(argv);
  if (args.command !== "init") throw new Error(`expected init, got ${args.command}`);
  return args;
}

describe("help and version", () => {
  it("prints root help to stderr and exits 1 for a bare invocation", () => {
    const result = run([]);
    expect(result.args).toBeUndefined();
    expect(result.errorCode).toBe("commander.help");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Usage: solidraw [options] [command]");
  });

  it("prints help for --help and -h on the root command", () => {
    for (const argv of [["--help"], ["-h"]]) {
      const result = run(argv);
      expect(result.errorCode).toBe("commander.helpDisplayed");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Usage: solidraw [options] [command]");
      expect(result.stderr).toBe("");
      expect(result.args).toBeUndefined();
    }
    // The implicit `help` subcommand is the same help, to stdout.
    const help = run(["help"]);
    expect(help.stdout).toContain("Usage: solidraw [options] [command]");
    expect(help.exitCode).toBe(0);
    expect(help.args).toBeUndefined();
  });

  it("prints help for every subcommand", () => {
    for (const [command, usage] of [
      ["init", "Usage: solidraw init [options] [dir]"],
      ["open", "Usage: solidraw open [options] [dir]"],
      ["export", "Usage: solidraw export [options] [dir]"],
      ["skill", "Usage: solidraw skill [options]"],
    ] as const) {
      for (const flag of ["--help", "-h"]) {
        const result = run([command, flag]);
        expect(result.errorCode, `${command} ${flag}`).toBe("commander.helpDisplayed");
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(usage);
        expect(result.args).toBeUndefined();
      }
    }
  });

  it("documents the commands in root help", () => {
    const { stdout } = run(["--help"]);
    for (const command of ["init [options] [dir]", "open [options] [dir]", "export [options] [dir]", "skill"]) {
      expect(stdout).toContain(command);
    }
  });

  it("prints the version for -V and --version, and rejects the old -v", () => {
    for (const argv of [["-V"], ["--version"], ["init", "-V"], ["open", "--version"], ["export", "-V"], ["skill", "-V"]]) {
      const result = run(argv);
      expect(result.errorCode).toBe("commander.version");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("9.9.9-test\n");
    }
    const legacy = failure(["-v"]);
    expect(legacy.errorCode).toBe("commander.unknownOption");
    expect(legacy.stderr).toContain("unknown option '-v'");
  });

  it("nudges agents towards `solidraw skill` from root help", () => {
    const { stdout } = run(["--help"]);
    expect(stdout).toContain(AGENT_NUDGE);
    expect(stdout).toContain("npx solidraw skill");
    // The nudge is a footer, after the command list.
    expect(stdout.indexOf(AGENT_NUDGE)).toBeGreaterThan(stdout.indexOf("skill"));
  });

  it("nudges agents from init, open, and export help, but not skill help", () => {
    for (const command of ["init", "open", "export"]) {
      const { stdout } = run([command, "--help"]);
      expect(stdout, command).toContain(AGENT_NUDGE);
      expect(stdout, command).toContain("npx solidraw skill");
    }
    for (const argv of [["skill", "--help"], ["help", "skill"]]) {
      const { stdout } = run(argv);
      expect(stdout).toContain("Usage: solidraw skill [options]");
      expect(stdout).not.toContain(AGENT_NUDGE);
      expect(stdout).not.toContain("npx solidraw skill");
    }
  });
});

describe("documented flags", () => {
  it("documents init's tri-state flags and help", () => {
    const { stdout } = run(["init", "--help"]);
    for (const flag of [
      "--overwrite",
      "--no-overwrite",
      "--immediate",
      "--no-immediate",
      "-i, --interactive",
      "--no-interactive",
      "-h, --help",
    ]) {
      expect(stdout).toContain(flag);
    }
    expect(stdout).toContain("default: solidraw-project");
  });

  it("documents open's flags and defaults", () => {
    const { stdout } = run(["open", "--help"]);
    for (const flag of ["-p, --port <port>", "--host [host]", "--open", "--no-open", "-h, --help"]) {
      expect(stdout).toContain(flag);
    }
    expect(stdout).toContain("default: 5173");
  });

  it("documents export's flags, choices, and defaults", () => {
    const { stdout } = run(["export", "--help"]);
    for (const flag of [
      "--page <selector>",
      "--element <selector>",
      "--split <mode>",
      "-f, --format <format>",
      "-o, --output <dir>",
      "-n, --name <basename>",
      "-t, --transparent",
      "--padding <px>",
      "--scale <factor>",
      "-d, --dark",
      "--no-daemon",
      "--stop",
      "-h, --help",
    ]) {
      expect(stdout).toContain(flag);
    }
    expect(stdout).toContain("default: 32");
    expect(stdout).toContain("default: 1");
    expect(stdout).toContain('default: "page"');
    expect(stdout).toContain('default: "png"');
    expect(stdout).toContain("<tmp>/solidraw-export/<unique>/");
  });

  it("explains the daemon and the stdout contract in root help", () => {
    const { stdout } = run(["--help"]);
    expect(stdout).toContain("absolute output file paths to stdout, one per line");
    expect(stdout).toContain("background daemon");
    expect(stdout).toContain("SOLIDRAW_EXPORT_DAEMON=0");
    expect(stdout).toContain("SOLIDRAW_EXPORT_IDLE_MS");
    expect(stdout).toContain("bundles Vite and the editor");
  });

  it("contains the documented examples", () => {
    const { stdout } = run(["--help"]);
    for (const example of [
      "npx solidraw init",
      "npx solidraw init my-drawing --immediate",
      "npx solidraw init . --overwrite --no-interactive",
      "npx solidraw open",
      "npx solidraw open ./my-app --port 3000 --no-open",
      "npx solidraw export",
      "npx solidraw export --page home --page about",
      "npx solidraw export --element home#header --element about#footer",
      "npx solidraw export --element 'home#*' --split element -f svg",
      "npx solidraw skill",
    ]) {
      expect(stdout).toContain(`\n  ${example}\n`);
    }
  });
});

describe("commands", () => {
  it("rejects the legacy direct-directory form and unknown words", () => {
    for (const argv of [["./app"], ["./app", "--port", "3000"], ["."], ["nope"]]) {
      const { stderr, errorCode } = failure(argv);
      expect(errorCode).toBe("commander.unknownCommand");
      expect(stderr).toContain("unknown command");
    }
  });

  it("rejects options that do not belong to the command", () => {
    expect(failure(["--nope"]).stderr).toContain("unknown option '--nope'");
    expect(failure(["open", "--page", "home"]).stderr).toContain("unknown option '--page'");
    expect(failure(["export", "--port", "3000"]).stderr).toContain("unknown option '--port'");
  });

  it("takes at most one directory", () => {
    for (const command of ["init", "open", "export"]) {
      const { stderr, errorCode } = failure([command, "a", "b"]);
      expect(errorCode).toBe("commander.excessArguments");
      expect(stderr).toContain("too many arguments");
    }
  });

  it("dispatches skill with no arguments and rejects extras", () => {
    expect(parse(["skill"])).toEqual({ command: "skill" });
    expect(failure(["skill", "extra"]).stderr).toContain("too many arguments");
    expect(failure(["skill", "--nope"]).stderr).toContain("unknown option '--nope'");
  });
});

describe("open", () => {
  it("defaults to the current directory and opening the browser", () => {
    expect(parse(["open"])).toEqual(openDefaults);
  });

  it("takes the directory before or after flags", () => {
    expect(open(["open", "./app"]).dir).toBe("./app");
    expect(open(["open", "--port", "3000", "proj", "--no-open"])).toEqual({
      ...openDefaults,
      dir: "proj",
      port: 3000,
      open: false,
    });
    expect(open(["open", "--", "my app"]).dir).toBe("my app");
  });

  it("parses --open and --no-open with the last one winning", () => {
    expect(open(["open", "--no-open"]).open).toBe(false);
    expect(open(["open", "--no-open", "--open"]).open).toBe(true);
    expect(open(["open", "--open", "--no-open"]).open).toBe(false);
  });

  it("parses both documented port forms", () => {
    expect(open(["open", "-p", "4173"]).port).toBe(4173);
    expect(open(["open", "--port", "3000"]).port).toBe(3000);
    expect(open(["open", "--port=8080"]).port).toBe(8080);
  });

  it("parses both documented host forms", () => {
    expect(open(["open", "--host"]).host).toBe(true);
    expect(open(["open", "--host="]).host).toBe(true);
    expect(open(["open", "--host", "127.0.0.1"]).host).toBe("127.0.0.1");
    expect(open(["open", "--host=0.0.0.0"]).host).toBe("0.0.0.0");
  });

  it("rejects a missing or invalid port", () => {
    expect(failure(["open", "--port"]).stderr).toContain("argument missing");
    expect(failure(["open", "--port", "--no-open"]).stderr).toContain("requires a value");
    expect(failure(["open", "--port", "nope"]).stderr).toContain("invalid port");
    expect(failure(["open", "--port="]).stderr).toContain("invalid port");
    expect(failure(["open", "--port=70000"]).stderr).toContain("invalid port");
  });
});

describe("init", () => {
  it("leaves dir and every flag undefined when omitted", () => {
    expect(parse(["init"])).toEqual({
      command: "init",
      dir: undefined,
      overwrite: undefined,
      immediate: undefined,
      interactive: undefined,
    });
  });

  it("takes the directory", () => {
    expect(init(["init", "my-app"]).dir).toBe("my-app");
  });

  it("parses each flag and lets the last of two opposite flags win", () => {
    expect(init(["init", "--overwrite"]).overwrite).toBe(true);
    expect(init(["init", "--no-overwrite"]).overwrite).toBe(false);
    expect(init(["init", "--overwrite", "--no-overwrite"]).overwrite).toBe(false);
    expect(init(["init", "--no-overwrite", "--overwrite"]).overwrite).toBe(true);

    expect(init(["init", "--immediate"]).immediate).toBe(true);
    expect(init(["init", "--no-immediate"]).immediate).toBe(false);
    expect(init(["init", "--immediate", "--no-immediate"]).immediate).toBe(false);
    expect(init(["init", "--no-immediate", "--immediate"]).immediate).toBe(true);

    expect(init(["init", "-i"]).interactive).toBe(true);
    expect(init(["init", "--interactive"]).interactive).toBe(true);
    expect(init(["init", "--no-interactive"]).interactive).toBe(false);
    expect(init(["init", "-i", "--no-interactive"]).interactive).toBe(false);
    expect(init(["init", "--no-interactive", "--interactive"]).interactive).toBe(true);
    expect(init(["init", "--no-interactive", "-i"]).interactive).toBe(true);
  });

  it("keeps the omitted flags undefined while others are set", () => {
    expect(init(["init", "my-app", "--overwrite"])).toEqual({
      command: "init",
      dir: "my-app",
      overwrite: true,
      immediate: undefined,
      interactive: undefined,
    });
    expect(init(["init", "--immediate", "my-app"])).toEqual({
      command: "init",
      dir: "my-app",
      overwrite: undefined,
      immediate: true,
      interactive: undefined,
    });
  });

  it("takes the directory before or after flags", () => {
    expect(
      init(["init", "--overwrite", "my-app", "--no-immediate", "-i"]),
    ).toEqual({
      command: "init",
      dir: "my-app",
      overwrite: true,
      immediate: false,
      interactive: true,
    });
  });

  it("treats words after -- as positional", () => {
    expect(parse(["init", "--", "--overwrite"])).toEqual({
      command: "init",
      dir: "--overwrite",
      overwrite: undefined,
      immediate: undefined,
      interactive: undefined,
    });
  });

  it("rejects unknown options", () => {
    expect(failure(["init", "--port", "3000"]).stderr).toContain("unknown option '--port'");
    expect(failure(["init", "--nope"]).stderr).toContain("unknown option '--nope'");
  });
});

describe("export", () => {
  it("defaults to png, page split, padding 32, and scale 1", () => {
    expect(parse(["export"])).toEqual(exportDefaults);
  });

  it("uses the shared daemon unless --no-daemon opts out", () => {
    expect(exportArgs(["export"]).daemon).toBe(true);
    expect(exportArgs(["export", "--no-daemon"]).daemon).toBe(false);
    expect(exportArgs(["export", "--no-daemon", "--page", "home"]).daemon).toBe(false);
    expect(exportArgs(["export", "--page", "home", "--no-daemon"]).daemon).toBe(false);
  });

  it("treats --stop as a lifecycle command that refuses a job's options", () => {
    expect(parse(["export", "--stop"])).toEqual({ command: "export-stop" });
    for (const argv of [
      ["export", "--stop", "--page", "home"],
      ["export", "--page", "home", "--stop"],
      ["export", "--stop", "."],
      ["export", "--stop", "--no-daemon"],
      ["export", "--stop", "--dark"],
      ["export", "--stop", "--", "dir"],
    ]) {
      expect(failure(argv).stderr).toContain("--stop cannot be combined");
    }
    // After `--` it is a directory, not the flag.
    expect(exportArgs(["export", "--", "--stop"]).dir).toBe("--stop");
  });

  it("takes the directory before or after flags", () => {
    expect(exportArgs(["export", "proj"]).dir).toBe("proj");
    expect(exportArgs(["export", "--page", "home", "proj"]).dir).toBe("proj");
    expect(exportArgs(["export", "proj", "--page", "home"]).dir).toBe("proj");
  });

  it("keeps repeated pages and elements as raw values in argv order", () => {
    const args = exportArgs([
      "export",
      "proj",
      "--page",
      "z",
      "--page=a",
      "--element",
      "c",
      "--element=b",
    ]);
    expect(args.pages).toEqual(["z", "a"]);
    expect(args.elements).toEqual(["c", "b"]);
  });

  it("leaves selectors raw for the planning layer", () => {
    const args = exportArgs(["export", "--element", "*", "--element", "home#a#b", "--element", "home#*"]);
    expect(args.elements).toEqual(["*", "home#a#b", "home#*"]);
  });

  it("parses every image control in long, short, and = forms", () => {
    expect(exportArgs(["export", "--split", "element"]).split).toBe("element");
    expect(exportArgs(["export", "--split=element"]).split).toBe("element");
    expect(exportArgs(["export", "--format", "svg"]).format).toBe("svg");
    expect(exportArgs(["export", "-f", "svg"]).format).toBe("svg");
    expect(exportArgs(["export", "--format=svg"]).format).toBe("svg");
    expect(exportArgs(["export", "--output", "out"]).output).toBe("out");
    expect(exportArgs(["export", "-o", "out"]).output).toBe("out");
    expect(exportArgs(["export", "--output=out"]).output).toBe("out");
    expect(exportArgs(["export", "--name", "scene"]).name).toBe("scene");
    expect(exportArgs(["export", "-n", "scene"]).name).toBe("scene");
    expect(exportArgs(["export", "--name=scene"]).name).toBe("scene");
    expect(exportArgs(["export", "--transparent"]).transparent).toBe(true);
    expect(exportArgs(["export", "-t"]).transparent).toBe(true);
    expect(exportArgs(["export", "--padding", "0"]).padding).toBe(0);
    expect(exportArgs(["export", "--padding=12"]).padding).toBe(12);
    expect(exportArgs(["export", "--scale", "2"]).scale).toBe(2);
    expect(exportArgs(["export", "--scale=1.5"]).scale).toBe(1.5);
    expect(exportArgs(["export", "--dark"]).dark).toBe(true);
    expect(exportArgs(["export", "-d"]).dark).toBe(true);
  });

  it("combines all controls without disturbing the defaults", () => {
    expect(
      exportArgs([
        "export",
        "--split",
        "element",
        "-f",
        "svg",
        "-o",
        "out",
        "-n",
        "scene",
        "-t",
        "--padding",
        "12",
        "-d",
      ]),
    ).toEqual({
      ...exportDefaults,
      split: "element",
      format: "svg",
      output: "out",
      name: "scene",
      transparent: true,
      padding: 12,
      dark: true,
    });
  });

  it("rejects an unknown split or format", () => {
    expect(failure(["export", "--split", "both"]).stderr).toContain("--split");
    expect(failure(["export", "--split="]).stderr).toContain("--split");
    expect(failure(["export", "--format", "jpeg"]).stderr).toContain("--format");
    expect(failure(["export", "--format="]).stderr).toContain("--format");
  });

  it("rejects invalid padding and scale values", () => {
    expect(failure(["export", "--padding=-1"]).stderr).toContain("non-negative");
    expect(failure(["export", "--padding=abc"]).stderr).toContain("non-negative");
    expect(failure(["export", "--padding="]).stderr).toContain("requires a value");
    expect(failure(["export", "--scale=0"]).stderr).toContain("positive");
    expect(failure(["export", "--scale=-2"]).stderr).toContain("positive");
    expect(failure(["export", "--scale=abc"]).stderr).toContain("positive");
    expect(failure(["export", "--scale="]).stderr).toContain("requires a value");
  });

  it("rejects --scale with SVG output in either order", () => {
    expect(failure(["export", "--format", "svg", "--scale", "2"]).stderr).toContain(
      "--scale applies to PNG output only",
    );
    expect(failure(["export", "--scale", "2", "--format", "svg"]).stderr).toContain(
      "--scale applies to PNG output only",
    );
    expect(failure(["export", "--format=svg", "--scale=2"]).stderr).toContain(
      "--scale applies to PNG output only",
    );
    expect(exportArgs(["export", "--format", "png", "--scale", "2"]).scale).toBe(2);
    expect(exportArgs(["export", "--scale", "2"]).format).toBe("png");
  });

  it("rejects unsafe --name values", () => {
    for (const name of ["", ".", "..", "a/b", "a\\b", "a\nb", "a\tb", "a\u0000b", "a\u007fb"]) {
      expect(failure(["export", `--name=${name}`]).stderr).toContain("--name");
    }
    expect(exportArgs(["export", "--name", "scene-2"]).name).toBe("scene-2");
  });

  it("requires a value for every value flag", () => {
    for (const flag of [
      "--page",
      "--element",
      "--split",
      "--format",
      "-f",
      "--output",
      "-o",
      "--name",
      "-n",
      "--padding",
      "--scale",
    ]) {
      expect(failure(["export", flag]).stderr, flag).toContain("argument missing");
      expect(failure(["export", flag, "--dark"]).stderr, flag).toMatch(/requires a value|Allowed choices/);
    }
    for (const flag of ["--port", "-p"]) {
      expect(failure(["open", flag]).stderr).toContain("argument missing");
    }
  });

  it("rejects empty = values", () => {
    expect(failure(["export", "--page="]).stderr).toContain("requires a value");
    expect(failure(["export", "--element="]).stderr).toContain("requires a value");
    expect(failure(["export", "--output="]).stderr).toContain("requires a value");
    expect(failure(["export", "--padding="]).stderr).toContain("requires a value");
    expect(failure(["export", "--scale="]).stderr).toContain("requires a value");
    expect(failure(["export", "--page", ""]).stderr).toContain("requires a value");
    expect(failure(["export", "--element", ""]).stderr).toContain("requires a value");
    expect(failure(["export", "--name="]).stderr).toContain("--name");
  });
});
