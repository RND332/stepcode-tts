import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_VOICE, VOICES } from "../src/voices.ts";

test("voice catalog contains the seven official StepAudio 3 voices", () => {
  assert.deepEqual(VOICES.map((voice) => voice.id), [
    "vibrant-youth",
    "lively-girl",
    "soft-spoken-gentleman",
    "magnetic-voiced-male",
    "zixinnansheng",
    "elegantgentle-female",
    "livelybreezy-female",
  ]);
  assert.equal(DEFAULT_VOICE, "elegantgentle-female");
});
