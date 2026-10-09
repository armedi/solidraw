import { join } from "@std/path";
import { ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import process from "node:process";

function esbuildPlatformFolder(): string {
  const os = Deno.build.os === "windows" ? "win32" : Deno.build.os;
  const arch = Deno.build.arch === "aarch64"
    ? "arm64"
    : Deno.build.arch === "x86_64"
    ? "x64"
    : Deno.build.arch;
  return `${os}-${arch}`;
}

function fileExists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

function findEsbuildBinary(): string | undefined {
  const folder = esbuildPlatformFolder();
  const binName = Deno.build.os === "windows" ? "esbuild.exe" : "esbuild";
  const roots = [
    join(Deno.cwd(), "node_modules"),
    join(Deno.cwd(), "apps", "shell", "node_modules"),
    join(Deno.cwd(), "packages", "design-ui", "node_modules"),
  ];
  for (const root of roots) {
    const direct = join(root, "@esbuild", folder, "bin", binName);
    if (fileExists(direct)) return direct;
    const store = join(root, ".deno");
    try {
      for (const entry of Deno.readDirSync(store)) {
        if (
          !entry.isDirectory || !entry.name.startsWith(`@esbuild+${folder}@`)
        ) continue;
        const candidate = join(
          store,
          entry.name,
          "node_modules",
          "@esbuild",
          folder,
          "bin",
          binName,
        );
        if (fileExists(candidate)) return candidate;
      }
    } catch {
      // This node_modules layout is not present.
    }
  }
  return undefined;
}

// The desktop binary extracts npm packages without a runnable esbuild executable.
const inDesktopBundle = (import.meta.dirname ?? "").includes("deno-compile-") ||
  Deno.execPath().includes("laufey");
if (inDesktopBundle && !process.env.ESBUILD_BINARY_PATH) {
  const binary = findEsbuildBinary();
  if (binary) process.env.ESBUILD_BINARY_PATH = binary;
}

// Deno desktop's compiled runtime throws from ChildProcess/Socket ref tracking
// (`unref` reads a missing handle). esbuild's service startup calls these
// unconditionally; keep the process alive if the native handle is absent.
function tolerateMissingHandle(proto: object, method: "ref" | "unref") {
  const original =
    (proto as Record<string, ((this: unknown) => unknown) | undefined>)[method];
  (proto as Record<string, (this: unknown) => unknown>)[method] = function () {
    if (typeof original !== "function") return this;
    try {
      return original.call(this);
    } catch {
      return this;
    }
  };
}

for (const proto of [ChildProcess.prototype, Socket.prototype]) {
  tolerateMissingHandle(proto, "ref");
  tolerateMissingHandle(proto, "unref");
}
