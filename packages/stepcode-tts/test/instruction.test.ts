import test from "node:test";
import assert from "node:assert/strict";
import { appendSkipTtsInstruction, SKIPTTS_INSTRUCTION } from "../src/instruction.ts";

test("skiptts instruction is appended once when speech is enabled", () => {
  const base = "Base instructions.";
  const appended = appendSkipTtsInstruction(base, true);
  assert.equal(appended, `${base}\n\n${SKIPTTS_INSTRUCTION}`);
  assert.equal(appendSkipTtsInstruction(appended, true), appended);
});

test("skiptts instruction is not added when speech is disabled", () => {
  assert.equal(appendSkipTtsInstruction("Base instructions.", false), "Base instructions.");
});
