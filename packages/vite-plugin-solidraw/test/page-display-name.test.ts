import { expect, test } from "vitest";
import {
  readPageDisplayNameFromSource,
  resolvePageDisplayName,
  setPageDisplayNameInSource,
} from "../src/server/page-display-name.ts";

test("reads export const name string literal", () => {
  const src = `export const name = "My Page";
export default function P() { return null; }`;
  expect(readPageDisplayNameFromSource(src)).toEqual({ kind: "literal", name: "My Page" });
  expect(resolvePageDisplayName(src, "file-slug")).toBe("My Page");
});

test("non-literal export const name falls back to file slug", () => {
  const src = `const label = "x";
export const name = label;
export default function P() { return null; }`;
  expect(readPageDisplayNameFromSource(src)).toEqual({ kind: "non-literal" });
  expect(resolvePageDisplayName(src, "folder")).toBe("folder");
});

test("setPageDisplayNameInSource rewrites literal only", () => {
  const src = `export const name = "Old";
export default function P() { return null; }`;
  const r = setPageDisplayNameInSource(src, "New Label");
  if (!r.ok) throw new Error(r.error);
  expect(r.content).toContain('export const name = "New Label"');
  expect(readPageDisplayNameFromSource(r.content)).toEqual({ kind: "literal", name: "New Label" });
});

test("setPageDisplayNameInSource refuses non-literal export", () => {
  const src = `export const name = getName();
export default function P() { return null; }`;
  const r = setPageDisplayNameInSource(src, "X");
  expect(r.ok).toBe(false);
});
