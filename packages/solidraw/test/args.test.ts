import { describe, expect, it } from "vitest";
import { HELP, parseCliArgs, type ExportArgs, type InitArgs, type OpenArgs } from "../src/args.ts";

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
  const args = parseCliArgs(argv);
  if (args.command !== "open") throw new Error(`expected open, got ${args.command}`);
  return args;
}

function exportArgs(argv: string[]): ExportArgs {
  const args = parseCliArgs(argv);
  if (args.command !== "export") throw new Error(`expected export, got ${args.command}`);
  return args;
}

function init(argv: string[]): InitArgs {
  const args = parseCliArgs(argv);
  if (args.command !== "init") throw new Error(`expected init, got ${args.command}`);
  return args;
}

describe("help and version", () => {
  it("prints help for a bare invocation", () => {
    expect(parseCliArgs([])).toEqual({ command: "help" });
  });

  it("recognises --help and --version anywhere before --", () => {
    for (const argv of [["-h"], ["--help"], ["open", "--help"], ["export", "-h"], ["open", "./app", "-h"]]) {
      expect(parseCliArgs(argv)).toEqual({ command: "help" });
    }
    for (const argv of [["-v"], ["--version"], ["open", "-v"], ["export", "--version"]]) {
      expect(parseCliArgs(argv)).toEqual({ command: "version" });
    }
  });

  it("treats words after -- as positional", () => {
    expect(parseCliArgs(["open", "--", "--help"])).toEqual({ ...openDefaults, dir: "--help" });
    expect(parseCliArgs(["export", "--", "--version"])).toEqual({ ...exportDefaults, dir: "--version" });
  });

  it("documents both commands, their flags, and the export defaults", () => {
    expect(HELP).toContain("solidraw init [dir]");
    expect(HELP).toContain("solidraw open [dir]");
    expect(HELP).toContain("solidraw export [dir]");
    for (const flag of [
      "--overwrite",
      "--no-overwrite",
      "--immediate",
      "--no-immediate",
      "-i, --interactive",
      "--no-interactive",
      "--open",
      "--no-open",
      "-p, --port",
      "--host",
      "--page",
      "--element",
      "--split",
      "-f, --format",
      "-o, --output",
      "-n, --name",
      "-t, --transparent",
      "--padding",
      "--scale",
      "-d, --dark",
      "--no-daemon",
      "--stop",
      "-h, --help",
      "-v, --version",
    ]) {
      expect(HELP).toContain(flag);
    }
    expect(HELP).toContain("png (default)");
    expect(HELP).toContain("page (default)");
    expect(HELP).toContain("init default: solidraw-project");
    expect(HELP).toContain("padding in pixels (default: 32)");
    expect(HELP).toContain("multiplier (default: 1)");
    expect(HELP).toContain("<tmp>/solidraw-export/<unique>/");
    expect(HELP).toContain("absolute output file paths to stdout, one per line");
    expect(HELP).toContain("background daemon");
    expect(HELP).toContain("SOLIDRAW_EXPORT_DAEMON=0");
    expect(HELP).toContain("SOLIDRAW_EXPORT_IDLE_MS");
  });

  it("contains the documented examples", () => {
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
    ]) {
      expect(HELP).toContain(`\n  ${example}\n`);
    }
  });
});

describe("commands", () => {
  it("rejects the legacy direct-directory form and unknown words", () => {
    for (const argv of [["./app"], ["./app", "--port", "3000"], ["."], ["nope"]]) {
      expect(() => parseCliArgs(argv)).toThrow(/unknown command/);
      expect(() => parseCliArgs(argv)).toThrow(/solidraw init \[dir\]/);
      expect(() => parseCliArgs(argv)).toThrow(/solidraw open \[dir\]/);
      expect(() => parseCliArgs(argv)).toThrow(/solidraw export \[dir\]/);
    }
  });

  it("rejects options that do not belong to the command", () => {
    expect(() => parseCliArgs(["--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["open", "--page", "home"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["export", "--port", "3000"])).toThrow(/unknown option/);
  });

  it("takes at most one directory", () => {
    expect(() => parseCliArgs(["open", "a", "b"])).toThrow(/at most one directory/);
    expect(() => parseCliArgs(["export", "a", "b"])).toThrow(/at most one directory/);
  });
});

describe("open", () => {
  it("defaults to the current directory and opening the browser", () => {
    expect(parseCliArgs(["open"])).toEqual(openDefaults);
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
    expect(() => parseCliArgs(["open", "--port"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["open", "--port", "--no-open"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["open", "--port", "nope"])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["open", "--port="])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["open", "--port=70000"])).toThrow(/invalid port/);
  });
});

describe("init", () => {
  it("leaves dir and every flag undefined when omitted", () => {
    expect(parseCliArgs(["init"])).toEqual({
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

  it("takes the directory before or after flags", () => {
    expect(init(["init", "my-app", "--overwrite"]).dir).toBe("my-app");
    expect(init(["init", "--immediate", "my-app"]).dir).toBe("my-app");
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
    expect(parseCliArgs(["init", "--", "--overwrite"])).toEqual({
      command: "init",
      dir: "--overwrite",
      overwrite: undefined,
      immediate: undefined,
      interactive: undefined,
    });
  });

  it("takes at most one directory", () => {
    expect(() => parseCliArgs(["init", "a", "b"])).toThrow(/at most one directory/);
  });

  it("rejects unknown options", () => {
    expect(() => parseCliArgs(["init", "--port", "3000"])).toThrow(/unknown option --port for 'init'/);
    expect(() => parseCliArgs(["init", "--nope"])).toThrow(/unknown option --nope for 'init'/);
  });

  it("still honours help and version", () => {
    expect(parseCliArgs(["init", "-h"])).toEqual({ command: "help" });
    expect(parseCliArgs(["init", "--version"])).toEqual({ command: "version" });
  });
});

describe("export", () => {
  it("defaults to png, page split, padding 32, and scale 1", () => {
    expect(parseCliArgs(["export"])).toEqual(exportDefaults);
  });

  it("uses the shared daemon unless --no-daemon opts out", () => {
    expect(exportArgs(["export"]).daemon).toBe(true);
    expect(exportArgs(["export", "--no-daemon"]).daemon).toBe(false);
    expect(exportArgs(["export", "--no-daemon", "--page", "home"]).daemon).toBe(false);
    expect(exportArgs(["export", "--page", "home", "--no-daemon"]).daemon).toBe(false);
  });

  it("treats --stop as a lifecycle command that refuses a job's options", () => {
    expect(parseCliArgs(["export", "--stop"])).toEqual({ command: "export-stop" });
    for (const argv of [
      ["export", "--stop", "--page", "home"],
      ["export", "--page", "home", "--stop"],
      ["export", "--stop", "."],
      ["export", "--stop", "--no-daemon"],
      ["export", "--stop", "--", "dir"],
    ]) {
      expect(() => parseCliArgs(argv)).toThrow(/--stop cannot be combined/);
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
    expect(() => parseCliArgs(["export", "--split", "both"])).toThrow(/--split/);
    expect(() => parseCliArgs(["export", "--split="])).toThrow(/--split/);
    expect(() => parseCliArgs(["export", "--format", "jpeg"])).toThrow(/--format/);
    expect(() => parseCliArgs(["export", "--format="])).toThrow(/--format/);
  });

  it("rejects invalid padding and scale values", () => {
    expect(() => parseCliArgs(["export", "--padding=-1"])).toThrow(/non-negative/);
    expect(() => parseCliArgs(["export", "--padding=abc"])).toThrow(/non-negative/);
    expect(() => parseCliArgs(["export", "--padding="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--scale=0"])).toThrow(/positive/);
    expect(() => parseCliArgs(["export", "--scale=-2"])).toThrow(/positive/);
    expect(() => parseCliArgs(["export", "--scale=abc"])).toThrow(/positive/);
    expect(() => parseCliArgs(["export", "--scale="])).toThrow(/requires a value/);
  });

  it("rejects --scale with SVG output in either order", () => {
    expect(() => parseCliArgs(["export", "--format", "svg", "--scale", "2"])).toThrow(
      /--scale applies to PNG output only/,
    );
    expect(() => parseCliArgs(["export", "--scale", "2", "--format", "svg"])).toThrow(
      /--scale applies to PNG output only/,
    );
    expect(() => parseCliArgs(["export", "--format=svg", "--scale=2"])).toThrow(
      /--scale applies to PNG output only/,
    );
    expect(exportArgs(["export", "--format", "png", "--scale", "2"]).scale).toBe(2);
    expect(exportArgs(["export", "--scale", "2"]).format).toBe("png");
  });

  it("rejects unsafe --name values", () => {
    for (const name of ["", ".", "..", "a/b", "a\\b", "a\nb", "a\tb", "a\u0000b", "a\u007fb"]) {
      expect(() => parseCliArgs(["export", `--name=${name}`])).toThrow(/--name/);
    }
    expect(exportArgs(["export", "--name", "scene-2"]).name).toBe("scene-2");
  });

  it("requires a value for every value flag", () => {
    for (const flag of ["--page", "--element", "--split", "--format", "-f", "--output", "-o", "--name", "-n", "--padding", "--scale"]) {
      expect(() => parseCliArgs(["export", flag])).toThrow(/requires a value/);
      expect(() => parseCliArgs(["export", flag, "--dark"])).toThrow(/requires a value/);
    }
    for (const flag of ["--port", "-p"]) {
      expect(() => parseCliArgs(["open", flag])).toThrow(/requires a value/);
    }
  });

  it("rejects empty = values", () => {
    expect(() => parseCliArgs(["export", "--page="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--element="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--output="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--padding="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--scale="])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--page", ""])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--element", ""])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["export", "--name="])).toThrow(/--name/);
  });
});
