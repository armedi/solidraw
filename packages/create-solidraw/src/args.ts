import { parseArgs } from "node:util";

export const DEFAULT_TARGET_DIR = ".solidraw";

/**
 * `create-solidraw`: scaffold a new project. Unset flags stay `undefined` so
 * init can tell "not passed" from an explicit `--no-…`; the last of two
 * opposite flags wins.
 */
export type InitArgs = {
  /** Target directory exactly as typed (init trims it); undefined when omitted. */
  dir?: string;
  /** --scratch: scaffold the fixed global scratchpad instead of a [dir]. */
  scratch?: boolean;
  /** --overwrite / --no-overwrite; the last one wins. */
  overwrite?: boolean;
  /** --immediate / --no-immediate; the last one wins. */
  immediate?: boolean;
  /** -i/--interactive / --no-interactive; the last one wins. */
  interactive?: boolean;
};

/** What `parseCreateArgs` resolved argv to: print something, or run init. */
export type CreateCommand = { kind: "help" } | { kind: "version" } | { kind: "init"; args: InitArgs };

/** A user-facing failure. The message is complete (it already names the tool). */
export class CliError extends Error {}

export const HELP = `Usage: create-solidraw [dir] [options]

Scaffold a new SoliDraw project. The project only needs solid-js.

Arguments:
  dir                  target directory (default: ${DEFAULT_TARGET_DIR})

Options:
  --scratch            scaffold the global scratchpad at ~/.solidraw/scratchpad
  --overwrite          empty a non-empty target directory (keeps .git) without asking
  --no-overwrite       exit with an error if the target directory is not empty
  --immediate          install dependencies and start the dev server after scaffolding
  --no-immediate       only print the next steps
  -i, --interactive    prompt for missing choices (default: when stdin is a TTY and CI is unset)
  --no-interactive     never prompt; use defaults
  -v, --version        print the version number
  -h, --help           display help for command

Examples:
  npm create solidraw@latest
  npm create solidraw@latest my-drawing -- --immediate
  npm create solidraw@latest -- --scratch --no-interactive --no-immediate
  pnpm create solidraw my-drawing --immediate
  npx create-solidraw@latest . --overwrite --no-interactive
`;

/** Every accepted tri-state spelling, by its raw argv form. */
const TRIPLE_FLAGS = {
  "--scratch": ["scratch", true],
  "--overwrite": ["overwrite", true],
  "--no-overwrite": ["overwrite", false],
  "--immediate": ["immediate", true],
  "--no-immediate": ["immediate", false],
  "-i": ["interactive", true],
  "--interactive": ["interactive", true],
  "--no-interactive": ["interactive", false],
} as const satisfies Record<string, readonly [keyof Omit<InitArgs, "dir">, boolean]>;

const HELP_FLAGS = new Set(["-h", "--help"]);
/** `-V` is an undocumented alias of `-v`; help shows only `-v, --version`. */
const VERSION_FLAGS = new Set(["-v", "-V", "--version"]);

function usageError(message: string): CliError {
  return new CliError(`create-solidraw: ${message}`);
}

/**
 * Parse argv (without node and the script). Pure: no IO, no exit.
 *
 * `strict: false` hands every option to us as a token, so this allowlist owns
 * all validation. That catches what `parseArgs` alone would not: unknown flags,
 * `--no-help` / `--no-version` (which `allowNegative` accepts for any declared
 * flag), `--overwrite=1`, and `-V` / `-iV` (which `parseArgs` cannot alias to
 * `-v`). Token order makes the last tri-state flag win, and anything after `--`
 * arrives as a positional.
 */
export function parseCreateArgs(argv: readonly string[]): CreateCommand {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      scratch: { type: "boolean" },
      overwrite: { type: "boolean" },
      immediate: { type: "boolean" },
      interactive: { type: "boolean", short: "i" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
    allowPositionals: true,
    allowNegative: true,
    strict: false,
    tokens: true,
  });

  const args: InitArgs = {};
  const positionals: string[] = [];
  let help = false;
  let version = false;

  for (const token of tokens) {
    if (token.kind === "positional") {
      positionals.push(token.value);
      continue;
    }
    if (token.kind !== "option") continue; // the `--` terminator

    const flag = token.rawName;
    if (!HELP_FLAGS.has(flag) && !VERSION_FLAGS.has(flag) && !Object.hasOwn(TRIPLE_FLAGS, flag)) {
      throw usageError(`unknown option '${flag}'`);
    }
    if (token.inlineValue) {
      throw usageError(`option '${flag}' does not take a value`);
    }
    if (HELP_FLAGS.has(flag)) {
      help = true;
    } else if (VERSION_FLAGS.has(flag)) {
      version = true;
    } else {
      const [key, value] = TRIPLE_FLAGS[flag as keyof typeof TRIPLE_FLAGS];
      args[key] = value as never;
    }
  }

  if (help) return { kind: "help" };
  if (version) return { kind: "version" };

  if (positionals.length > 1) {
    throw usageError(
      `expected at most one target directory, got ${positionals.length}: ${positionals
        .map((p) => JSON.stringify(p))
        .join(" ")}`,
    );
  }
  if (positionals.length === 1) args.dir = positionals[0];
  if (args.scratch === true && args.dir !== undefined) {
    throw usageError("--scratch cannot be combined with a target directory");
  }
  return { kind: "init", args };
}
