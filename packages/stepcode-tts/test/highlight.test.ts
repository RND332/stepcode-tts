import test from "node:test";
import assert from "node:assert/strict";
import { advanceSpokenEnd, createPhraseTiming, estimatePhraseDurationMs, progressOffset, wordSpans } from "../src/highlight.ts";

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

test("phrase timing reserves punctuation pauses before advancing", () => {
  const timing = createPhraseTiming("A. B");
  assert.equal(timing.estimatedDurationMs, 410);
  assert.equal(timing.offsetAt(0, 410), 0);
  assert.equal(timing.offsetAt(60, 410), 1);
  assert.equal(timing.offsetAt(250, 410), 2);
  assert.equal(timing.offsetAt(300, 410), 3);
  assert.equal(timing.offsetAt(350, 410), 3);
  assert.equal(timing.offsetAt(400, 410), 4);
  assert.equal(timing.offsetAt(410, 410), 4);
  assert.equal(timing.offsetAt(410, 410, false), 3);
});

test("phrase timing gives Han characters a conservative speech weight", () => {
  assert.ok(estimatePhraseDurationMs("中文") > estimatePhraseDurationMs("ab"));
});

test("phrase timing scales the same word rhythm to exact PCM duration", () => {
  const timing = createPhraseTiming("Hello world.");
  assert.equal(timing.offsetAt(200, 400), timing.offsetAt(400, 800));
  assert.equal(timing.offsetAt(600, 800), timing.offsetAt(300, 400));
});

test("phrase timing never splits a grapheme", () => {
  const text = "👋 emoji";
  const timing = createPhraseTiming(text);
  for (let playedMs = 0; playedMs <= 1000; playedMs += 10) {
    const offset = timing.offsetAt(playedMs, 1000);
    assert.equal(/[\uD800-\uDBFF]$/u.test(text.slice(0, offset)), false);
  }
});
