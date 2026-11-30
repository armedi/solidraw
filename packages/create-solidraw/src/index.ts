import * as prompts from "@clack/prompts";
import { HELP, parseCreateArgs, type InitArgs } from "./args.js";
import { CancelledError, runInit } from "./init.js";
import { createSolidrawVersion } from "./manifest.js";

export type CliIO = {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test seam for the scaffold step (default: runInit). */
  init?: (args: InitArgs) => Promise<void>;
};

/**
 * Run create-solidraw and resolve to the process exit code. Help, version and
 * usage errors never open a prompt. A cancel resolves to `1` (the prompt has
 * already printed "Operation cancelled") so `create … && cd …` stops; any
 * other failure rejects, and the bin prints it and exits `1`.
 */
export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => void process.stderr.write(text));

  let command: ReturnType<typeof parseCreateArgs>;
  try {
    command = parseCreateArgs(argv);
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    stderr("Run `create-solidraw --help` for usage.\n");
    return 1;
  }

  if (command.kind === "help") {
    stdout(HELP);
    return 0;
  }
  if (command.kind === "version") {
    stdout(`${createSolidrawVersion()}\n`);
    return 0;
  }

  // Ctrl+C while a prompt is open is consumed by clack's raw mode and resolves
  // the prompt as a cancel symbol. Outside a prompt (or in a non-TTY) the
  // signal would kill the process before we can report it, so handle it here:
  // print the same message and exit 1 instead of the default 130.
  const onSigint = (): void => {
    prompts.cancel("Operation cancelled");
    process.exit(1);
  };
  process.on("SIGINT", onSigint);
  try {
    await (io.init ?? runInit)(command.args);
    return 0;
  } catch (error) {
    if (error instanceof CancelledError) return 1;
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
  }
}
