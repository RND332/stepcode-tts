import test from "node:test";
import assert from "node:assert/strict";
import {
  SUPPORTED_STEPCODE_VERSION,
  assertSupportedStepCodeVersion,
} from "../src/compatibility.ts";

test("compatibility assertion accepts Step Code 0.3.1", () => {
  assert.equal(SUPPORTED_STEPCODE_VERSION, "0.3.1");
  assert.doesNotThrow(() => assertSupportedStepCodeVersion("0.3.1"));
});

test("compatibility assertion rejects other versions with the exact error", () => {
  for (const version of ["0.3.0", "0.3.2", ""]) {
    assert.throws(() => assertSupportedStepCodeVersion(version), {
      name: "Error",
      message: `Step Code TTS requires Step Code 0.3.1. Found ${version}.`,
    });
  }
});
