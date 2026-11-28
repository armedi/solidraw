import { Command, InvalidArgumentError, Option } from "commander";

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

/** `solidraw skill`: print the bundled agent manual. */
export type SkillArgs = { command: "skill" };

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

export type CliArgs = InitArgs | OpenArgs | ExportArgs | ExportStopArgs | SkillArgs;

/** Where a command's work happens. A handler runs only for its own command. */
export type CliHandlers = {
  init(args: InitArgs): void | Promise<void>;
  open(args: OpenArgs): void | Promise<void>;
  export(args: ExportArgs | ExportStopArgs): void | Promise<void>;
  skill(): void | Promise<void>;
};

/**
 * The nudge shown by root and per-command help, so agents find the manual that
 * `--help` deliberately leaves out. `skill --help` omits it.
 */
export const AGENT_NUDGE = `Agents: run \`npx solidraw skill\` first. It prints the workflows, project
rules, and scene authoring guidance that --help leaves out.`;

const EXAMPLES = `Examples:
  npx solidraw init
  npx solidraw init my-drawing --immediate
  npx solidraw init . --overwrite --no-interactive
  npx solidraw open
  npx solidraw open ./my-app --port 3000 --no-open
  npx solidraw export
  npx solidraw export --page home --page about
  npx solidraw export --element home#header --element about#footer
  npx solidraw export --element 'home#*' --split element -f svg
  npx solidraw skill`;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * A value flag's value. Commander consumes the next argv entry even when it is
 * another flag, so `--output --dark` would otherwise name a directory
 * `--dark`. Reject anything that looks like an option, and an empty value.
 */
function flagValue(flag: string) {
  return (raw: string): string => {
    if (raw === "" || looksLikeFlag(raw)) {
      throw new InvalidArgumentError(`${flag} requires a value`);
    }
    return raw;
  };
}

/** `--dark` and `-d` are flags; `-1` and `-0.5` are values. */
function looksLikeFlag(raw: string): boolean {
  return raw.startsWith("--") || /^-[A-Za-z]/.test(raw);
}

/** A repeatable value flag keeps every value, in argv order. */
function repeatable(flag: string) {
  const one = flagValue(flag);
  return (raw: string, previous: string[] | undefined): string[] => [...(previous ?? []), one(raw)];
}

function parsePort(raw: string): number {
  // `--port -1` (a following flag) is a missing value; `--port=` is an empty,
  // invalid port. The two are different mistakes.
  if (raw.startsWith("-")) throw new InvalidArgumentError("--port requires a value");
  if (!/^\d+$/.test(raw)) throw new InvalidArgumentError(`invalid port ${raw}`);
  const port = Number(raw);
  if (port > 65535) throw new InvalidArgumentError(`invalid port ${raw}`);
  return port;
}

function parseOutputName(raw: string): string {
  if (raw === "" || looksLikeFlag(raw)) {
    throw new InvalidArgumentError("--name requires a value");
  }
  if (
    raw === "." ||
    raw === ".." ||
    raw.includes("/") ||
    raw.includes("\\") ||
    CONTROL_CHARACTERS.test(raw)
  ) {
    throw new InvalidArgumentError(
      `--name must be a plain filename without path separators or control characters, got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

function parsePadding(raw: string): number {
  if (raw.trim() === "" || looksLikeFlag(raw)) throw new InvalidArgumentError("--padding requires a value");
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new InvalidArgumentError(`--padding must be a non-negative number, got ${raw}`);
  }
  return n;
}

function parseScale(raw: string): number {
  if (raw.trim() === "" || looksLikeFlag(raw)) throw new InvalidArgumentError("--scale requires a value");
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError(`--scale must be a positive number, got ${raw}`);
  }
  return n;
}

type InitOptions = {
  overwrite?: boolean;
  immediate?: boolean;
  interactive?: boolean;
};

function toInitArgs(dir: string | undefined, options: InitOptions): InitArgs {
  return {
    command: "init",
    dir,
    overwrite: options.overwrite,
    immediate: options.immediate,
    interactive: options.interactive,
  };
}

type OpenOptions = {
  port?: number;
  host?: string | true;
  open?: boolean;
};

function toOpenArgs(dir: string | undefined, options: OpenOptions): OpenArgs {
  // `--host=` parses as an empty string; the original parser treated it as the
  // bare flag, so keep that meaning. `--open` has no default so that its help
  // line stays readable; omitted means true.
  const host = options.host === "" ? true : options.host;
  return { command: "open", dir: dir ?? ".", port: options.port, host, open: options.open ?? true };
}

type ExportOptions = {
  page?: string[];
  element?: string[];
  split: "page" | "element";
  format: "png" | "svg";
  output?: string;
  name?: string;
  transparent?: boolean;
  padding: number;
  scale: number;
  dark?: boolean;
  daemon?: boolean;
  stop?: boolean;
};

function toExportArgs(dir: string | undefined, options: ExportOptions): ExportArgs {
  return {
    command: "export",
    dir: dir ?? ".",
    pages: options.page ?? [],
    elements: options.element ?? [],
    split: options.split,
    format: options.format,
    output: options.output,
    name: options.name,
    transparent: options.transparent === true,
    padding: options.padding,
    scale: options.scale,
    dark: options.dark === true,
    daemon: options.daemon ?? true,
  };
}

/** Options the user actually passed, as their canonical long flags. */
function explicitOptions(command: Command): string[] {
  return command.options
    .filter((option) => command.getOptionValueSource(option.attributeName()) === "cli")
    .map((option) => option.long ?? `--${option.attributeName()}`);
}

/**
 * Build the CLI. Commander owns parsing, help, version, error formatting and
 * exit codes; the handlers own what each command does.
 *
 * `configure` runs on the root command before any subcommand exists. Commander
 * copies `exitOverride` and the output configuration to a subcommand when it is
 * created, so a test that captures output or overrides the exit must configure
 * the root here; applying them after this function returns would leave the
 * subcommands calling `process.exit()` and writing to the real streams.
 */
export function buildProgram(version: string, handlers: CliHandlers, configure?: (program: Command) => void): Command {
  const program = new Command();
  program.name("solidraw");
  configure?.(program);
  program
    .description("SoliDraw editor and image export for a Solid project")
    .version(version)
    .addHelpText(
      "after",
      `\nThe project needs solid-js installed. SoliDraw bundles Vite and the editor;\nthe project does not install them.\n\nBy default export reuses one warm background daemon per install; --no-daemon\n(or SOLIDRAW_EXPORT_DAEMON=0) runs it in-process. SOLIDRAW_EXPORT_IDLE_MS sets\nthe daemon's idle lifetime in milliseconds (default 1800000; 0 = until --stop).\n\nExport prints absolute output file paths to stdout, one per line. Progress,\nwarnings, and errors go to stderr.\n\n${EXAMPLES}\n\n${AGENT_NUDGE}\n`,
    );

  program
    .command("init")
    .description("Scaffold a new SoliDraw project")
    .argument("[dir]", "target directory (default: solidraw-project)")
    .option("--overwrite", "empty a non-empty target directory (keeps .git) without asking")
    .option("--no-overwrite", "exit with an error if the target directory is not empty")
    .option("--immediate", "install dependencies and start the dev server after scaffolding")
    .option("--no-immediate", "only print the next steps")
    .option("-i, --interactive", "prompt for missing choices (default: when stdin is a TTY and CI is unset)")
    .option("--no-interactive", "never prompt; use defaults")
    .addHelpText("after", `\n${AGENT_NUDGE}\n`)
    .action((dir: string | undefined, options: InitOptions) => handlers.init(toInitArgs(dir, options)));

  program
    .command("open")
    .description("Start the SoliDraw editor server (default: opens the browser)")
    .argument("[dir]", "project directory (default: current working directory)")
    .option("-p, --port <port>", "port to listen on (default: 5173); when set, that port is required", parsePort)
    .option("--host [host]", "bind address; no value listens on all interfaces")
    .option("--open", "open the editor in a browser (default)")
    .option("--no-open", "start the server without opening a browser")
    .addHelpText("after", `\n${AGENT_NUDGE}\n`)
    .action((dir: string | undefined, options: OpenOptions) => handlers.open(toOpenArgs(dir, options)));

  program
    .command("export")
    .description("Export pages or elements to image files")
    .argument("[dir]", "project directory (default: current working directory)")
    .option("--page <selector>", "page slug, display name, or zero-based index; repeatable", repeatable("--page"))
    .option(
      "--element <selector>",
      "element id or <page-slug>#<id>; <page-slug>#* for all elements; repeatable",
      repeatable("--element"),
    )
    .addOption(
      new Option("--split <mode>", "one image per page (page), or one per selected element (element)")
        .choices(["page", "element"])
        .default("page"),
    )
    .addOption(new Option("-f, --format <format>", "output format").choices(["png", "svg"]).default("png"))
    .option("-o, --output <dir>", "output directory (default: <tmp>/solidraw-export/<unique>/)", flagValue("--output"))
    .option("-n, --name <basename>", "output basename override", parseOutputName)
    .option("-t, --transparent", "transparent background")
    .option("--padding <px>", "content padding in pixels", parsePadding, 32)
    .option("--scale <factor>", "PNG resolution multiplier; PNG output only", parseScale, 1)
    .option("-d, --dark", "dark theme export")
    .option("--no-daemon", "run the export in this process instead of the shared daemon")
    .option("--stop", "stop the shared export daemon for this install and exit")
    .addHelpText("after", `\n${AGENT_NUDGE}\n`)
    .action((dir: string | undefined, options: ExportOptions, command: Command) => {
      if (options.stop === true) {
        // `--stop` is a lifecycle command, not a job: it is resolved before any
        // export validation and refuses to be combined with a job's options.
        const other = explicitOptions(command).find((flag) => flag !== "--stop");
        if (other !== undefined) {
          command.error(`error: --stop cannot be combined with other export options (got ${JSON.stringify(other)})`);
        }
        if (dir !== undefined) {
          command.error(`error: --stop cannot be combined with other export options (got ${JSON.stringify(dir)})`);
        }
        return handlers.export({ command: "export-stop" });
      }
      if (command.getOptionValueSource("scale") === "cli" && options.format === "svg") {
        command.error("error: --scale applies to PNG output only");
      }
      return handlers.export(toExportArgs(dir, options));
    });

  program
    .command("skill")
    .description("Print the SoliDraw manual for agents")
    .action(() => handlers.skill());

  return program;
}
