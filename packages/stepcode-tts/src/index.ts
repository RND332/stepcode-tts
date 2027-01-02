import { STEPCODE_VERSION } from "@step-harness/coding-agent";
import type { ExtensionAPI } from "@step-harness/coding-agent";
import { assertSupportedStepCodeVersion } from "./compatibility.ts";
import { registerStepCodeTts } from "./register.ts";

export default function stepCodeTts(pi: ExtensionAPI): void {
  assertSupportedStepCodeVersion(STEPCODE_VERSION.value);
  registerStepCodeTts(pi);
}
