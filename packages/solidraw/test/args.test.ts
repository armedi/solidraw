import { describe, expect, it } from "vitest";
import { HELP, parseCliArgs } from "../src/args.ts";

describe("parseCliArgs", () => {
  it("defaults to the current directory", () => {
    expect(parseCliArgs([])).toMatchObject({ dir: ".", help: false, version: false, open: false });
  });

  it("takes a positional directory", () => {
    expect(parseCliArgs(["./app"]).dir).toBe("./app");
    expect(parseCliArgs(["--", "my app"]).dir).toBe("my app");
  });

  it("parses port, host, and open", () => {
    expect(parseCliArgs(["--port", "3000", "--open", "proj"])).toMatchObject({
      port: 3000,
      open: true,
      dir: "proj",
    });
    expect(parseCliArgs(["-p", "4173"]).port).toBe(4173);
    expect(parseCliArgs(["--port=8080"]).port).toBe(8080);
    expect(parseCliArgs(["--host"]).host).toBe(true);
    expect(parseCliArgs(["--host", "127.0.0.1"]).host).toBe("127.0.0.1");
    expect(parseCliArgs(["--host=0.0.0.0"]).host).toBe("0.0.0.0");
  });

  it("flags help and version", () => {
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(parseCliArgs(["-h"]).help).toBe(true);
    expect(parseCliArgs(["--version"]).version).toBe(true);
    expect(parseCliArgs(["-v"]).version).toBe(true);
    expect(HELP).toContain("solidraw [dir]");
    expect(HELP).toContain("--port");
  });

  it("rejects unknown options and a bad port", () => {
    expect(() => parseCliArgs(["--nope"])).toThrow(/unknown option/);
    expect(() => parseCliArgs(["--port"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["--port", "nope"])).toThrow(/invalid port/);
    expect(() => parseCliArgs(["a", "b"])).toThrow(/at most one directory/);
  });
});
