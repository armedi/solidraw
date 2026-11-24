export type HostFlag = string | true;

export type OpenArgs = {
  command: "open";
  dir: string;
  /** Set only when the user passed `--port`. The server then binds that port exactly. */
  port?: number;
  /** `true` means all interfaces (Vite's bare `--host`). */
  host?: HostFlag;
  open: boolean;
};

export type ExportArgs = {
  command: "export";
  dir: string;
  /** Raw `--page` values, in argv order. */
  pages: string[];
  /** Raw `--element` values, in argv order. */
  elements: string[];
  split: "page" | "element";
  format: "png" | "svg";
  output?: string;
  name?: string;
  transparent: boolean;
  padding: number;
  scale: number;
  dark: boolean;
  /** False with `--no-daemon`: run the export in this process. */
  daemon: boolean;
};

/** `solidraw export --stop`: stop the shared daemon, no job involved. */
export type ExportStopArgs = { command: "export-stop" };

/** `solidraw init`: scaffold a new project. Unset flags are `undefined`, so init can tell "not passed" from "--no-…". */
export type InitArgs = {
  command: "init";
  /** Target directory exactly as typed (init trims it); undefined when omitted. */
  dir?: string;
  /** --overwrite / --no-overwrite; the last one wins. */
  overwrite?: boolean;
  /** --immediate / --no-immediate; the last one wins. */
  immediate?: boolean;
  /** -i/--interactive / --no-interactive; the last one wins. */
  interactive?: boolean;
};

export type CliArgs =
  | { command: "help" }
  | { command: "version" }
  | InitArgs
  | OpenArgs
  | ExportArgs
  | ExportStopArgs;

export const HELP = `solidraw — SoliDraw editor and image export for a Solid project

Usage:
  solidraw init [dir] [options]
  solidraw open [dir] [options]
  solidraw export [dir] [options]

Commands:
  init      Scaffold a new SoliDraw project
  open      Start the SoliDraw editor server (default: opens the browser)
  export    Export pages or elements to image files

  dir    Project directory (open/export default: current working directory;
         init default: solidraw-project)

init options:
      --overwrite         Empty a non-empty target directory (keeps .git) without asking
      --no-overwrite      Exit with an error if the target directory is not empty
      --immediate         Install dependencies and start the dev server after scaffolding
      --no-immediate      Only print the next steps
  -i, --interactive       Prompt for missing choices (default: when stdin is a TTY and CI is unset)
      --no-interactive    Never prompt; use defaults
  -h, --help              Show this help
  -v, --version           Print the version

open options:
  -p, --port <port>   Port to listen on (default: 5173).
                      When set, that port is required: SoliDraw exits if it is taken.
      --host [host]   Bind address. --host with no value listens on all interfaces.
      --open          Open the editor in a browser (default)
      --no-open       Start the server without opening a browser
  -h, --help          Show this help
  -v, --version       Print the version

export options:
      --page <selector>     Page slug, display name, or zero-based index. Repeatable.
      --element <selector>  Element id, or page-slug#element-id. Repeatable.
                            Use page-slug#* for every top-level element on a page.
      --split <mode>        page (default): one image per selected page.
                            element: one image per selected element.
  -f, --format <format>     png (default) or svg
  -o, --output <dir>        Output directory (default: <tmp>/solidraw-export/<unique>/)
  -n, --name <basename>     Output basename override
  -t, --transparent         Transparent background
      --padding <px>        Content padding in pixels (default: 32)
      --scale <factor>      PNG resolution multiplier (default: 1); PNG output only
  -d, --dark                Dark theme export
      --no-daemon           Run the export in this process instead of the shared daemon
      --stop                Stop the shared export daemon for this install and exit
  -h, --help                Show this help
  -v, --version             Print the version

The project needs solid-js installed. SoliDraw bundles Vite and the editor;
the project does not install them.

Export reuses one warm background daemon per install; --no-daemon (or
SOLIDRAW_EXPORT_DAEMON=0) runs it in-process. SOLIDRAW_EXPORT_IDLE_MS sets the
daemon's idle lifetime in milliseconds (default 1800000; 0 = until --stop).
Export prints absolute output file paths to stdout, one per line. Progress,
warnings, and errors go to stderr.

Examples:
  npx solidraw init
  npx solidraw init my-drawing --immediate
  npx solidraw init . --overwrite --no-interactive
  npx solidraw open
  npx solidraw open ./my-app --port 3000 --no-open
  npx solidraw export
  npx solidraw export --page home --page about
  npx solidraw export --element home#header --element about#footer
  npx solidraw export --element 'home#*' --split element -f svg
`;

function takeValue(argv: string[], i: number, flag: string): string {
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("-")) {
    throw new Error(`solidraw: ${flag} requires a value\n\n${HELP}`);
  }
  return v;
}

function requireValue(argv: string[], i: number, flag: string): string {
  const v = takeValue(argv, i, flag);
  if (v === "") throw new Error(`solidraw: ${flag} requires a value\n\n${HELP}`);
  return v;
}

/** The value of `--flag=value`; an empty value is a missing one. */
function parseSelectorValue(raw: string, flag: string): string {
  if (raw === "") throw new Error(`solidraw: ${flag} requires a value\n\n${HELP}`);
  return raw;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`solidraw: invalid port ${raw}`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new Error(`solidraw: invalid port ${raw}`);
  return port;
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function parseOutputName(raw: string): string {
  if (
    raw === "" ||
    raw === "." ||
    raw === ".." ||
    raw.includes("/") ||
    raw.includes("\\") ||
    CONTROL_CHARACTERS.test(raw)
  ) {
    throw new Error(
      `solidraw: --name must be a plain filename without path separators or control characters, got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function parsePadding(raw: string): number {
  if (raw.trim() === "") throw new Error(`solidraw: --padding requires a value\n\n${HELP}`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`solidraw: --padding must be a non-negative number, got ${raw}`);
  }
  return n;
}

function parseScale(raw: string): number {
  if (raw.trim() === "") throw new Error(`solidraw: --scale requires a value\n\n${HELP}`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`solidraw: --scale must be a positive number, got ${raw}`);
  }
  return n;
}

function parseOpen(argv: string[]): OpenArgs {
  let open = true;
  let port: number | undefined;
  let host: HostFlag | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--open") {
      open = true;
    } else if (a === "--no-open") {
      open = false;
    } else if (a === "--port" || a === "-p") {
      port = parsePort(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--port=")) {
      port = parsePort(a.slice("--port=".length));
    } else if (a === "--host") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) host = true;
      else {
        host = next;
        i++;
      }
    } else if (a.startsWith("--host=")) {
      const value = a.slice("--host=".length);
      host = value === "" ? true : value;
    } else if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    } else if (a.startsWith("-")) {
      throw new Error(`solidraw: unknown option ${a} for 'open'\n\n${HELP}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length > 1) {
    throw new Error(`solidraw: expected at most one directory, got ${positionals.join(" ")}\n\n${HELP}`);
  }

  return { command: "open", dir: positionals[0] ?? ".", port, host, open };
}

function parseInit(argv: string[]): InitArgs {
  let overwrite: boolean | undefined;
  let immediate: boolean | undefined;
  let interactive: boolean | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--overwrite") {
      overwrite = true;
    } else if (a === "--no-overwrite") {
      overwrite = false;
    } else if (a === "--immediate") {
      immediate = true;
    } else if (a === "--no-immediate") {
      immediate = false;
    } else if (a === "-i" || a === "--interactive") {
      interactive = true;
    } else if (a === "--no-interactive") {
      interactive = false;
    } else if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    } else if (a.startsWith("-")) {
      throw new Error(`solidraw: unknown option ${a} for 'init'\n\n${HELP}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length > 1) {
    throw new Error(`solidraw: expected at most one directory, got ${positionals.join(" ")}\n\n${HELP}`);
  }

  return { command: "init", dir: positionals[0], overwrite, immediate, interactive };
}

function parseExport(argv: string[]): ExportArgs | ExportStopArgs {
  // `--stop` is a lifecycle command, not a job: it is resolved before any
  // export validation and refuses to be combined with a job's options.
  const separator = argv.indexOf("--");
  const flagPart = separator === -1 ? argv : argv.slice(0, separator);
  if (flagPart.includes("--stop")) {
    const others = flagPart.filter((token) => token !== "--stop");
    if (separator !== -1) others.push(...argv.slice(separator));
    if (others.length > 0) {
      throw new Error(
        `solidraw: --stop cannot be combined with other export options (got ${JSON.stringify(others[0])})\n\n${HELP}`,
      );
    }
    return { command: "export-stop" };
  }

  const pages: string[] = [];
  const elements: string[] = [];
  let split: "page" | "element" = "page";
  let format: "png" | "svg" = "png";
  let svgFormat = false;
  let output: string | undefined;
  let name: string | undefined;
  let transparent = false;
  let padding: number | undefined;
  let scale: number | undefined;
  let dark = false;
  let daemon = true;
  const positionals: string[] = [];

  const setSplit = (value: string) => {
    if (value !== "page" && value !== "element") {
      throw new Error(`solidraw: --split must be 'page' or 'element', got ${JSON.stringify(value)}`);
    }
    split = value;
  };
  const setFormat = (value: string) => {
    if (value !== "png" && value !== "svg") {
      throw new Error(`solidraw: --format must be 'png' or 'svg', got ${JSON.stringify(value)}`);
    }
    format = value;
    svgFormat = value === "svg";
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--page") {
      pages.push(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--page=")) {
      pages.push(parseSelectorValue(a.slice("--page=".length), "--page"));
    } else if (a === "--element") {
      elements.push(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--element=")) {
      elements.push(parseSelectorValue(a.slice("--element=".length), "--element"));
    } else if (a === "--split") {
      setSplit(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--split=")) {
      setSplit(a.slice("--split=".length));
    } else if (a === "--format" || a === "-f") {
      setFormat(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--format=")) {
      setFormat(a.slice("--format=".length));
    } else if (a === "--output" || a === "-o") {
      output = requireValue(argv, i, a);
      i++;
    } else if (a.startsWith("--output=")) {
      output = parseSelectorValue(a.slice("--output=".length), "--output");
    } else if (a === "--name" || a === "-n") {
      name = parseOutputName(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--name=")) {
      name = parseOutputName(a.slice("--name=".length));
    } else if (a === "--transparent" || a === "-t") {
      transparent = true;
    } else if (a === "--padding") {
      padding = parsePadding(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--padding=")) {
      padding = parsePadding(a.slice("--padding=".length));
    } else if (a === "--scale") {
      scale = parseScale(requireValue(argv, i, a));
      i++;
    } else if (a.startsWith("--scale=")) {
      scale = parseScale(a.slice("--scale=".length));
    } else if (a === "--dark" || a === "-d") {
      dark = true;
    } else if (a === "--no-daemon") {
      daemon = false;
    } else if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    } else if (a.startsWith("-")) {
      throw new Error(`solidraw: unknown option ${a} for 'export'\n\n${HELP}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length > 1) {
    throw new Error(`solidraw: expected at most one directory, got ${positionals.join(" ")}\n\n${HELP}`);
  }
  if (scale !== undefined && svgFormat) {
    throw new Error("solidraw: --scale applies to PNG output only");
  }

  return {
    command: "export",
    dir: positionals[0] ?? ".",
    pages,
    elements,
    split,
    format,
    output,
    name,
    transparent,
    padding: padding ?? 32,
    scale: scale ?? 1,
    dark,
    daemon,
  };
}

/** `-h/--help` or `-v/--version` anywhere before a `--` short-circuits parsing. */
function earlyFlag(argv: string[]): "help" | "version" | undefined {
  let version = false;
  for (const a of argv) {
    if (a === "--") break;
    if (a === "--help" || a === "-h") return "help";
    if (a === "--version" || a === "-v") version = true;
  }
  return version ? "version" : undefined;
}

/**
 * Parse the command line. A bare invocation shows help; the tool is
 * unreleased, so there is no legacy direct-directory form.
 */
export function parseCliArgs(argv: string[]): CliArgs {
  const early = earlyFlag(argv);
  if (early !== undefined) return { command: early };

  const [command, ...rest] = argv;
  if (command === undefined) return { command: "help" };
  if (command === "init") return parseInit(rest);
  if (command === "open") return parseOpen(rest);
  if (command === "export") return parseExport(rest);

  if (command.startsWith("-")) {
    throw new Error(
      `solidraw: unknown option ${command}. Use 'solidraw init [dir]', 'solidraw open [dir]', or 'solidraw export [dir]'.\n\n${HELP}`,
    );
  }
  throw new Error(
    `solidraw: unknown command ${JSON.stringify(command)}. Use 'solidraw init [dir]', 'solidraw open [dir]', or 'solidraw export [dir]'.\n\n${HELP}`,
  );
}
