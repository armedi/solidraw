import { describe, expect, it } from "vitest";
import { LruMap } from "../src/shared/lru.ts";

describe("LruMap", () => {
  it("never grows past its capacity and evicts the oldest entry", () => {
    const lru = new LruMap<string, number>(128);
    for (let i = 0; i < 1000; i++) lru.set(`key-${i}`, i);
    expect(lru.size).toBe(128);
    expect(lru.has("key-871")).toBe(false);
    expect(lru.has("key-872")).toBe(true);
    expect(lru.get("key-999")).toBe(999);

    const small = new LruMap<string, number>(2);
    small.set("a", 1);
    small.set("b", 2);
    small.set("c", 3);
    expect(small.size).toBe(2);
    expect(small.has("a")).toBe(false);
    expect([...small.keys()]).toEqual(["b", "c"]);
  });

  it("refreshes recency on a hit", () => {
    const lru = new LruMap<string, number>(3);
    lru.set("a", 1);
    lru.set("b", 2);
    lru.set("c", 3);
    expect(lru.get("a")).toBe(1);
    lru.set("d", 4);
    expect(lru.has("a")).toBe(true);
    expect(lru.has("b")).toBe(false);
    expect([...lru.keys()]).toEqual(["c", "a", "d"]);
  });

  it("re-setting updates the value and moves the entry to the newest end", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    lru.set("a", 10);
    lru.set("c", 3);
    expect(lru.get("a")).toBe(10);
    expect(lru.has("b")).toBe(false);
    // The assertion above is a hit, so "a" is now the newest entry.
    expect([...lru.keys()]).toEqual(["c", "a"]);
  });

  it("supports delete and clear", () => {
    const lru = new LruMap<string, number>(4);
    lru.set("a", 1);
    lru.set("b", 2);
    expect(lru.delete("a")).toBe(true);
    expect(lru.delete("a")).toBe(false);
    expect(lru.size).toBe(1);
    lru.clear();
    expect(lru.size).toBe(0);
    expect(lru.get("b")).toBeUndefined();
  });

  it("refuses a non-positive capacity", () => {
    expect(() => new LruMap<string, number>(0)).toThrow(/capacity/);
  });
});
