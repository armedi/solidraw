import { expect, test } from "vitest";
import { mermaidSourceOf } from "../src/mermaid/source.ts";

test.each([
  [{ code: "\nflowchart LR\n A &lt;--&gt; B &amp; C  \n" }, "ignored", "flowchart LR\n A <--> B & C"],
  [{ source: "\nsequenceDiagram\n A->>B: Hi\n" }, "ignored", "sequenceDiagram\n A->>B: Hi"],
  [{ code: "  " }, "\nflowchart TB\n A --> B\n  ", "flowchart TB\n A --> B"],
  [{ code: 1 }, "\npie\n", "pie"],
  [{}, "", ""],
])("diagram source normalization: %j", (props, text, expected) => {
  expect(mermaidSourceOf({ type: "mermaid", props, parent: null,
    children: [{ type: "#text", props: { text }, children: [], parent: null }] })).toBe(expected);
});
