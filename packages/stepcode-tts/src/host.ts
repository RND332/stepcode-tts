import { getAgentDir } from "@step-harness/coding-agent";
import { createHostAdapter, type HostAdapter } from "./host-adapter.ts";
import { createSettingsStore } from "./settings.ts";

export type { HostAdapter } from "./host-adapter.ts";
export { createHostAdapter } from "./host-adapter.ts";

export interface TtsHostModule {
  readonly settings: ReturnType<typeof createSettingsStore>;
  readonly host: HostAdapter;
}

export function createTtsHostModule(): TtsHostModule {
  return {
    settings: createSettingsStore(getAgentDir()),
    host: createHostAdapter(),
  };
}
