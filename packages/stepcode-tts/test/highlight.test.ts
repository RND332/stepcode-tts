import test from "node:test";
import assert from "node:assert/strict";
import { advanceSpokenEnd, estimatePhraseDurationMs, progressOffset, wordSpans } from "../src/highlight.ts";

test("wordSpans returns UTF-16 offsets for word-like segments only", () => {
  assert.deepEqual(wordSpans("Hello, 世界! 👋"), [
    { start: 0, end: 5 },
    { start: 7, end: 9 },
  ]);
  assert.deepEqual(wordSpans("👋 emoji"), [{ start: 3, end: 8 }]);
  assert.deepEqual(wordSpans("..."), []);
});

test("advanceSpokenEnd snaps forward to word ends and never decreases", () => {
  const text = "alpha beta";
  assert.equal(advanceSpokenEnd(text, 0, 3), 5);
  assert.equal(advanceSpokenEnd(text, 5, 2), 5);
  assert.equal(advanceSpokenEnd(text, 5, 7), 10);
  assert.equal(advanceSpokenEnd(text, 10, 10), 10);
  assert.equal(advanceSpokenEnd(text, 10, 100), 10);
  assert.equal(advanceSpokenEnd("alpha ", 0, 6), 5);
  assert.equal(advanceSpokenEnd(text, 12, 0), 12);
});

test("estimatePhraseDurationMs is deterministic and includes punctuation pauses", () => {
  assert.equal(estimatePhraseDurationMs(""), 250);
  assert.equal(estimatePhraseDurationMs("Hi"), 250);
  assert.equal(estimatePhraseDurationMs("A longer phrase."), estimatePhraseDurationMs("A longer phrase."));
  assert.ok(estimatePhraseDurationMs("A longer phrase.") > estimatePhraseDurationMs("A longer phrase"));
  assert.ok(estimatePhraseDurationMs("👋".repeat(20)) > estimatePhraseDurationMs("short"));
});

test("progressOffset clamps playback and interpolates integer offsets", () => {
  assert.equal(progressOffset(10, 20, -100, 1000), 10);
  assert.equal(progressOffset(10, 20, 0, 1000), 10);
  assert.equal(progressOffset(10, 20, 500, 1000), 15);
  assert.equal(progressOffset(10, 20, 1000, 1000), 20);
  assert.equal(progressOffset(10, 20, 2000, 1000), 20);
  assert.equal(progressOffset(10, 20, 100, 0), 10);
});
