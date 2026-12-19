import { describe, it, expect } from "vitest";
import { canonicalJson } from "../src/store/canonical.js";

describe("canonicalJson", () => {
  it("is independent of key insertion order", () => {
    const a = { b: 1, a: 2, c: { z: 1, y: 2 } };
    const b = { a: 2, c: { y: 2, z: 1 }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":2,"b":1,"c":{"y":2,"z":1}}');
  });

  it("preserves array order", () => {
    expect(canonicalJson({ x: [3, 1, 2] })).toBe('{"x":[3,1,2]}');
  });

  it("omits undefined object properties", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it("handles primitives and nested arrays of objects", () => {
    expect(canonicalJson({ list: [{ b: 1, a: 2 }, null, true, "s"] })).toBe(
      '{"list":[{"a":2,"b":1},null,true,"s"]}'
    );
  });

  it("produces no whitespace", () => {
    const out = canonicalJson({ a: [1, 2], b: "x y" });
    expect(out).toBe('{"a":[1,2],"b":"x y"}');
    expect(/\s/.test(out.replace(/"[^"]*"/g, ""))).toBe(false);
  });

  it("keeps number formatting identical for equal values", () => {
    expect(canonicalJson({ n: 1.0 })).toBe(canonicalJson({ n: 1 }));
  });
});
