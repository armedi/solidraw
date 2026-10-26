export type HostFlag = string | true;

export type CliArgs = {
  help: boolean;
  version: boolean;
  open: boolean;
  /** Set only when the user passed `--port`. The server then binds that port exactly. */
  port?: number;
  /** `true` means all interfaces (Vite's bare `--host`). */
  host?: HostFlag;
  dir: string;
};

export const HELP = `solidraw — SoliDraw editor for a Solid project

Usage:
  solidraw [dir] [options]

  dir    Project directory (default: current working directory)

Options:
  -p, --port <port>   Port to listen on (default: 5173).
                      When set, that port is required: SoliDraw exits if it is taken.
      --host [host]   Bind address. --host with no value listens on all interfaces.
      --open          Open the editor in a browser
  -h, --help          Show this help
  -v, --version       Print the version

The project needs solid-js installed. SoliDraw bundles Vite and the editor;
the project does not install them.

Examples:
  npx solidraw
  npx solidraw ./my-app --port 3000 --open
`;

function takeValue(argv: string[], i: number, flag: string): string {
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("-")) {
    throw new Error(`solidraw: ${flag} requires a value\n\n${HELP}`);
  }
  return v;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`solidraw: invalid port ${raw}`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new Error(`solidraw: invalid port ${raw}`);
  return port;
}

export function parseCliArgs(argv: string[]): CliArgs {
  let help = false;
  let version = false;
  let open = false;
  let port: number | undefined;
  let host: HostFlag | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--version" || a === "-v") {
      version = true;
    } else if (a === "--open") {
      open = true;
    } else if (a === "--port" || a === "-p") {
      port = parsePort(takeValue(argv, i, a));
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
      throw new Error(`solidraw: unknown option ${a}\n\n${HELP}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length > 1) {
    throw new Error(`solidraw: expected at most one directory, got ${positionals.join(" ")}\n\n${HELP}`);
  }

  return { help, version, open, port, host, dir: positionals[0] ?? "." };
}
