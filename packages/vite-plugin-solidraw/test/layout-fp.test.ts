import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { layoutSlotFingerprint, reorderJsxChildrenByKeys } from "../src/server/jsx-structure.ts";

test("reorder permutes layout slot hashes but not slot set for basic App", () => {
  const app = readFileSync(new URL("../../../examples/basic/pages/canvas.tsx", import.meta.url), "utf8");
  const before = layoutSlotFingerprint(app);
  const r = reorderJsxChildrenByKeys(app, 6, 4, ["0.1", "0.2", "0.0"], "0");
  if (!r.ok) throw new Error(r.error);
  const after = layoutSlotFingerprint(r.content);
  expect(after.slots).not.toBe(before.slots);
  expect(after.slotSet).toBe(before.slotSet);
});
