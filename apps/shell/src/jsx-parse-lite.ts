import * as acorn from "acorn";
import jsx from "acorn-jsx";

const TsxParser = acorn.Parser.extend(jsx());

export function validateJsxSource(
  source: string,
): { ok: true } | { ok: false; error: string } {
  try {
    TsxParser.parse(source, { ecmaVersion: "latest", sourceType: "module" });
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const loc = (e as { loc?: { line: number; column: number } }).loc;
    const at = loc ? ` (${loc.line}:${loc.column})` : "";
    return { ok: false, error: `Parse error${at}: ${msg}` };
  }
}

export function parseErrorLocation(error: string): { line: number; column: number } | null {
  const m = error.match(/\((\d+):(\d+)\)/);
  if (!m) return null;
  return { line: Number(m[1]), column: Number(m[2]) };
}
