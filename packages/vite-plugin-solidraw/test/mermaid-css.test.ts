import { describe, expect, test } from "vitest";
import type { TLShape } from "tldraw";
import { scopeMermaidCss } from "../src/mermaid/diagram.ts";
import { shapeRecord } from "../src/renderer/shape-props.ts";
import { shapeToPatchProps } from "../src/client/shape-patch.ts";
import type { PlanEntry } from "../src/renderer/reconcile.ts";

const scope = (id: string, body: string) => `@scope ([data-mermaid-shape-id="${id}"]) {\n${body}\n}`;

function entry(props: Record<string, unknown>): PlanEntry {
  return {
    key: "a.tsx#0", file: "a.tsx", sourceId: "0", parentKey: null, siblingIndex: 0,
    node: { type: "mermaid", props, children: [], parent: null },
  };
}

describe("scopeMermaidCss", () => {
  test("wraps ordinary rules in a scope rooted at the shape", () => {
    expect(scopeMermaidCss("shape:abc", ".pele-node[data-id='A'] rect { fill: red; }"))
      .toBe(scope("shape:abc", ".pele-node[data-id='A'] rect { fill: red; }"));
  });

  test("keeps :scope and .pele custom-property overrides", () => {
    const css = ":scope { --pele-accent: #e03131; }\n.pele { --pele-line: #1971c2; }";
    expect(scopeMermaidCss("shape:abc", css)).toBe(scope("shape:abc", css));
  });

  test("drops unmatched closing braces instead of closing @scope early", () => {
    expect(scopeMermaidCss("s", "} body { display: none } } .leak { color: red }"))
      .toBe(scope("s", "  body { display: none }   .leak { color: red }"));
  });

  test("neutralizing a brace cannot join the surrounding tokens into a URL", () => {
    const out = scopeMermaidCss("s", "u}rl({) } body { color: red }");
    expect(out).toContain("u rl({)");
    expect(out).not.toContain("url(");
    expect(out.endsWith("body { color: red }\n}")).toBe(true);
  });

  test("ignores braces in quoted strings, escapes, and comments", () => {
    const css = `.x::after { content: "a\\"}b"; }
.y::before { content: '\\'}\\''; }
/* } { } */
.z { color: red; }`;
    expect(scopeMermaidCss("s", css)).toBe(scope("s", css));
  });

  test("closes an unclosed rule inside the block", () => {
    expect(scopeMermaidCss("s", ".x { color: red")).toBe(scope("s", ".x { color: red}"));
  });

  test("ends a bad string at an unescaped newline so its braces cannot escape", () => {
    const out = scopeMermaidCss("s", 'a { content: "\n} } body { color: red }');
    expect(out).toContain('a { content: "\n}   body { color: red }');
    expect(out.endsWith("body { color: red }\n}")).toBe(true);
  });

  test("normalizes CRLF before scanning escaped URL names", () => {
    const out = scopeMermaidCss("s", ".a { background: \\75\r\nrl(}) } body { color: red }");
    expect(out).toContain("\\75\nrl(}) } body { color: red }");
    expect(out.endsWith("body { color: red }\n}")).toBe(true);
  });

  test("closes dangling strings, comments, URLs, and backslashes", () => {
    expect(scopeMermaidCss("s", '.x { content: "abc')).toBe(scope("s", '.x { content: "abc"}'));
    expect(scopeMermaidCss("s", ".x { /* abc")).toBe(scope("s", ".x { /* abc*/}"));
    expect(scopeMermaidCss("s", ".x { background: url(abc")).toBe(scope("s", ".x { background: url(abc)}"));
    expect(scopeMermaidCss("s", '.x { content: "abc\\')).toBe(scope("s", '.x { content: "abc"}'));
  });

  test.each([
    "url(})",
    "URL(})",
    "\\75 rl(})",
    "u\\72 l(})",
  ])("treats unquoted %s contents as URL data, including braces", (fn) => {
    const out = scopeMermaidCss("s", `.x { background: ${fn} } body { color: red }`);
    expect(out).toContain(fn);
    expect(out.endsWith("body { color: red }\n}")).toBe(true);
  });

  test("a #url( prefix is a hash token, not a URL", () => {
    const out = scopeMermaidCss("s", "#url(/*) } } body { color: red } */");
    expect(out.endsWith("body { color: red } */\n}")).toBe(true);
  });

  test("strips document-global at-rules, including inside grouping rules", () => {
    const out = scopeMermaidCss("s", `@keyframes pulse { from { fill: red } }
@property --leak { syntax: "<color>"; inherits: true; initial-value: red; }
@media (min-width: 1px) { @font-face { font-family: leak; src: local(Arial); } .ok { fill: blue } }
.pele { --pele-accent: #e03131; }`);
    expect(out).not.toContain("@keyframes");
    expect(out).not.toContain("@property");
    expect(out).not.toContain("@font-face");
    expect(out).not.toContain("leak");
    expect(out).toContain("@media (min-width: 1px)");
    expect(out).toContain(".ok { fill: blue }");
    expect(out).toContain(".pele { --pele-accent: #e03131; }");
  });

  test("returns an empty string for empty or whitespace-only CSS", () => {
    expect(scopeMermaidCss("s", "")).toBe("");
    expect(scopeMermaidCss("s", " \n\t ")).toBe("");
    expect(scopeMermaidCss("s", "@keyframes pulse { from { fill: red } }")).toBe("");
  });

  test("neutralizes CSS made only of stray closing braces", () => {
    expect(scopeMermaidCss("s", "} }")).toBe("");
  });

  test("escapes the shape id in the attribute selector", () => {
    expect(scopeMermaidCss('shape:"a\\b', ".x{}"))
      .toBe('@scope ([data-mermaid-shape-id="shape:\\"a\\\\b"]) {\n.x{}\n}');
  });
});

describe("Mermaid css props", () => {
  test("JSX css reaches the shape and non-empty canvas writeback", () => {
    const record = shapeRecord(entry({ code: "flowchart LR\n A-->B", css: ".pele { fill: red }" }), "page:1");
    expect(record.props).toMatchObject({ source: "flowchart LR\n A-->B", css: ".pele { fill: red }" });
    const shape = { ...record, type: "solidraw-mermaid" } as unknown as TLShape;
    expect(shapeToPatchProps(shape).css).toBe(".pele { fill: red }");
  });

  test("missing and non-string css default to empty and are not written back", () => {
    const missing = shapeRecord(entry({ code: "flowchart LR\n A-->B" }), "page:1");
    const nonString = shapeRecord(entry({ code: "flowchart LR\n A-->B", css: 42 }), "page:1");
    expect(missing.props.css).toBe("");
    expect(nonString.props.css).toBe("");
    for (const record of [missing, nonString]) {
      const shape = { ...record, type: "solidraw-mermaid" } as unknown as TLShape;
      expect(shapeToPatchProps(shape).css).toBeUndefined();
    }
  });
});
