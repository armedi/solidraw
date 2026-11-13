import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, expect, test } from "vitest";
import {
  MERMAID_REPORT_KINDS,
  MERMAID_REPORT_NOTE_WORDING,
  MERMAID_REPORT_WORDING,
  plainReportMessage,
  plainReportNote,
} from "../src/client/mermaid-convert-wording.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const converterSource = readFileSync(path.resolve(here, "../src/mermaid/convert/map.ts"), "utf8");

type Node = Record<string, any>;

function walk(node: Node | null | undefined, visit: (node: Node) => void) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (["loc", "start", "end", "extra", "comments", "tokens", "errors"].includes(key)) continue;
    if (Array.isArray(value)) {
      for (const child of value) walk(child as Node, visit);
    } else if (value && typeof value === "object" && typeof value.type === "string") {
      walk(value as Node, visit);
    }
  }
}

function memberTarget(node: Node | undefined): string | null {
  if (!node || node.type !== "MemberExpression" || node.computed) return null;
  const object = node.object?.type === "Identifier" ? node.object.name : null;
  const property = node.property?.type === "Identifier" ? node.property.name : null;
  return object && property ? `${object}.${property}` : null;
}

function converterReportKinds() {
  const ast = parse(converterSource, { sourceType: "module", plugins: ["typescript"] }) as unknown as Node;
  const literals = new Set<string>();
  const dynamic: Array<{ name: string; target: string | null }> = [];
  walk(ast, (node) => {
    if (node.type !== "CallExpression" || node.callee?.type !== "Identifier") return;
    const name = node.callee.name as string;
    if (!["addEntry", "addSourceEntry", "addScopedEntry"].includes(name)) return;
    const kind = node.arguments?.[1];
    if (kind?.type === "StringLiteral") literals.add(kind.value as string);
    else dynamic.push({ name, target: memberTarget(node.arguments?.[0]) });
  });
  return { literals, dynamic };
}

function converterNotes() {
  const ast = parse(converterSource, { sourceType: "module", plugins: ["typescript"] }) as unknown as Node;
  let notes: string[] = [];
  walk(ast, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === "notes" &&
      node.init?.type === "ArrayExpression"
    ) {
      notes = node.init.elements
        .filter((element: Node) => element?.type === "StringLiteral")
        .map((element: Node) => element.value as string);
    }
  });
  return notes;
}

const BANNED = /textShadowLod|\bPele\b|palette|\bSVG\b|\b[a-z]+-[a-z]+\b/;

describe("plain-language conversion report", () => {
  test("the wording table covers every kind the converter can emit", () => {
    const { literals, dynamic } = converterReportKinds();
    // The only non-literal call is the omission path, guarded by the three
    // known primitive kinds below. A new dynamic path or a changed guard must
    // update this test (and the wording table).
    expect(dynamic).toEqual([{ name: "addEntry", target: "ctx.omissions" }]);
    expect(converterSource.replace(/\s+/g, " ")).toContain(
      'if (p.kind === "image" || p.kind === "use" || p.kind === "other") {',
    );
    const converterKinds = [...literals, "image", "use", "other"].sort();
    expect(converterKinds).toEqual([...MERMAID_REPORT_KINDS].sort());
  });

  test("every wording is short, plain, and works the count into the sentence", () => {
    for (const kind of MERMAID_REPORT_KINDS) {
      for (const count of [1, 2]) {
        const sentence = MERMAID_REPORT_WORDING[kind](count);
        expect(sentence, kind).toContain(String(count));
        expect(sentence, kind).not.toContain("×");
        expect(sentence, kind).not.toMatch(BANNED);
      }
      expect(MERMAID_REPORT_WORDING[kind](1)).not.toBe(MERMAID_REPORT_WORDING[kind](2));
    }
  });

  test("the notes keep every meaning in plain words", () => {
    const notes = converterNotes();
    expect(notes).toHaveLength(5);
    expect(notes.sort()).toEqual(Object.keys(MERMAID_REPORT_NOTE_WORDING).sort());
    for (const note of Object.values(MERMAID_REPORT_NOTE_WORDING)) {
      expect(note.length).toBeGreaterThan(20);
      expect(note).not.toMatch(BANNED);
    }
  });

  test("unknown kinds and notes fall back to the converter's own sentence", () => {
    expect(plainReportMessage("kind-added-later", 3, "The converter's diagnostic sentence."))
      .toBe("The converter's diagnostic sentence.");
    expect(plainReportNote("A note added later.")).toBe("A note added later.");
  });
});
