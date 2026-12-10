import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cliSkillText, printSkill, runCli } from "../src/cli.ts";

const manualPath = new URL("../SKILL.md", import.meta.url);
const manual = readFileSync(manualPath, "utf8");

function captureStdout(): { write: ReturnType<typeof vi.spyOn>; read: () => string } {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write);
  return { write, read: () => chunks.join("") };
}

describe("solidraw skill", () => {
  it("loads the manual from the package root", () => {
    expect(manual.length).toBeGreaterThan(0);
    expect(cliSkillText()).toBe(manual.replace(/\n*$/, "\n"));
  });

  it("prints the manual to stdout and nothing to stderr", async () => {
    const out = captureStdout();
    const err: string[] = [];
    const errWrite = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);
    try {
      await runCli(["skill"]);
    } finally {
      errWrite.mockRestore();
      out.write.mockRestore();
    }
    expect(out.read()).toBe(manual.replace(/\n*$/, "\n"));
    expect(err.join("")).toBe("");
  });

  it("ends the manual with exactly one newline and never truncates it", () => {
    const text = cliSkillText();
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
    expect(text).toBe(manual.replace(/\n*$/, "\n"));
  });

  it("covers the whole scene-authoring surface", () => {
    for (const needle of [
      "@solidraw-page-id",
      "solidraw/jsx",
      "export const name",
      "<mermaid>",
      "autoSize={false}",
      "SolidrawPointerEvent",
      "npx solidraw export",
      "npm create solidraw@latest <dir> -- --no-interactive --no-immediate",
      "tsc --noEmit",
    ]) {
      expect(cliSkillText(), needle).toContain(needle);
    }
  });

  it("warns about the style sharp edges", () => {
    // Prose wraps at 80 columns; compare with line breaks folded to spaces.
    const text = cliSkillText().replace(/\s+/g, " ");
    expect(text).toContain("Hex, `rgb()`, and CSS colour names all fall back");
    expect(text).toContain("there is no `r` prop");
    expect(text).toContain("data-solidraw-id");
    expect(text).toContain("cannot be edited on the canvas");
  });

  it("does not mention --help flags that do not exist", () => {
    const text = cliSkillText();
    // The manual points at `--help` rather than duplicating the flag list; the
    // flags it does name must be real. This catches stale flag names drifting
    // into the manual after a CLI change.
    // CSS custom properties (`--pele-*`) look like flags but are diagram
    // styling, not CLI options; they are documented in the custom-CSS section.
    const flags = new Set(
      (text.match(/--[A-Za-z][A-Za-z-]*/g) ?? []).filter((flag) => !flag.startsWith("--pele-")),
    );
    const solidrawFlags = new Set([
      "--help",
      "--version",
      "--port",
      "--host",
      "--open",
      "--no-open",
      "--page",
      "--element",
      "--split",
      "--format",
      "--output",
      "--name",
      "--transparent",
      "--padding",
      "--scale",
      "--dark",
      "--no-daemon",
      "--stop",
      "--scratch",
      // TypeScript's compiler flag, not a solidraw flag.
      "--noEmit",
    ]);
    // Scaffolding moved to `create-solidraw`, so its flags are not `solidraw`
    // flags; the manual may only name them in a section that says so.
    const createSolidrawFlags = new Set([
      "--overwrite",
      "--no-overwrite",
      "--immediate",
      "--no-immediate",
      "--interactive",
      "--no-interactive",
    ]);

    const unknown = [...flags].filter((flag) => !solidrawFlags.has(flag) && !createSolidrawFlags.has(flag));
    expect(unknown).toEqual([]);

    // Split on headings: a create-solidraw flag must sit in a section that
    // names `create-solidraw`, so no reader mistakes it for a `solidraw` flag.
    const sections: string[] = [];
    let current = "";
    for (const line of text.split("\n")) {
      if (/^#{1,6}\s/.test(line) && current !== "") {
        sections.push(current);
        current = line;
      } else {
        current += `\n${line}`;
      }
    }
    sections.push(current);

    for (const flag of createSolidrawFlags) {
      for (const section of sections) {
        if (!new RegExp(`${flag}(?![A-Za-z-])`).test(section)) continue;
        // Not just the word: the section must say these are not solidraw flags.
        expect(section, `${flag} must be attributed to create-solidraw`).toMatch(
          /create-solidraw` flags, not `solidraw` flags/,
        );
      }
    }
  });

  it("survives a closed stdout pipe (EPIPE) without throwing", () => {
    const error = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    const emitted: unknown[] = [];
    const fake = {
      write: () => {
        throw error;
      },
      on: (event: string, listener: (err: unknown) => void) => {
        if (event === "error") emitted.push(listener);
        return fake;
      },
    };
    const stdout = process.stdout;
    Object.defineProperty(process, "stdout", { value: fake, configurable: true });
    try {
      expect(() => printSkill()).not.toThrow();
      expect(emitted).toHaveLength(1);
    } finally {
      Object.defineProperty(process, "stdout", { value: stdout, configurable: true });
    }
  });
});
