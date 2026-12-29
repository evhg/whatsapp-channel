import { describe, expect, test } from "bun:test";
import { autoTypingEnabled, autoTypingNote } from "./auto-typing";

describe("autoTypingEnabled", () => {
  test("only 0 turns it off", () => {
    expect(autoTypingEnabled("0")).toBe(false);
    expect(autoTypingEnabled(" 0 ")).toBe(false);
  });

  test("unset, blank, 1 or anything else leaves it on", () => {
    for (const raw of [undefined, "", " ", "1", "false", "off", "no", "00"])
      expect(autoTypingEnabled(raw)).toBe(true);
  });
});

describe("autoTypingNote", () => {
  test("says nothing while the variable is unset or plainly on", () => {
    expect(autoTypingNote(undefined)).toBeUndefined();
    expect(autoTypingNote(" ")).toBeUndefined();
    expect(autoTypingNote("1")).toBeUndefined();
  });

  test("confirms that 0 turned it off", () => {
    expect(autoTypingNote("0")).toContain("no automatic");
  });

  test("says so when a value that looks like off was not understood", () => {
    expect(autoTypingNote("off")).toContain('"off" is not 0');
    expect(autoTypingNote("off")).toContain("stays on");
  });
});
