export const SUPPORTED_STEPCODE_VERSION = "0.3.1";

export function assertSupportedStepCodeVersion(version: string): void {
  if (version !== SUPPORTED_STEPCODE_VERSION) {
    throw new Error(`Step Code TTS requires Step Code ${SUPPORTED_STEPCODE_VERSION}. Found ${version}.`);
  }
}
