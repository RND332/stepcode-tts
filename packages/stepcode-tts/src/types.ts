import type { ProviderAuthContext } from "./auth.ts";

export type VoiceId = string;

export interface PlayerConfig {
  readonly command: string;
  readonly args: readonly string[];
}

export interface Settings {
  readonly enabled: boolean;
  readonly voice: VoiceId;
  readonly player: PlayerConfig;
}

export interface BranchMark {
  readonly manager: object;
  readonly entryIds: readonly string[];
}

export interface Clock {
  now(): number;
}

export const PCM_FORMAT = {
  encoding: "s16le",
  sampleRate: 24_000,
  channels: 1,
  bytesPerSample: 2,
} as const;

export const PCM_BYTES_PER_SECOND = PCM_FORMAT.sampleRate * PCM_FORMAT.channels * PCM_FORMAT.bytesPerSample;

export interface WordSpan {
  readonly start: number;
  readonly end: number;
}

export interface PhraseDraft {
  readonly text: string;
  readonly transcriptStart: number;
  readonly transcriptEnd: number;
}

export interface Phrase extends PhraseDraft {
  readonly id: number;
  readonly streamId: number;
  readonly sequence: number;
  readonly generation: number;
  readonly branchMark: BranchMark;
  readonly words: readonly WordSpan[];
  readonly voice: VoiceId;
  readonly player: PlayerConfig;
  readonly ignoreEnabled: boolean;
}

export interface TranscriptView {
  readonly text: string;
  readonly spokenEnd: number;
  readonly state: "waiting" | "speaking" | "stopped" | "error";
}

export interface PlaybackProgress {
  readonly playedMs: number;
  readonly bufferedMs: number;
}

export interface SpeechRequest {
  readonly text: string;
  readonly voice: VoiceId;
}

export interface AudioResult {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export type PlayerResult =
  | { readonly kind: "played" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "error"; readonly code: "player_missing" | "player_exit" | "player_error" };

export type OutcomeCode =
  | "idle" | "disabled" | "not_tui" | "not_clean" | "no_assistant" | "already_spoken"
  | "empty_text" | "too_long" | "stale" | "cancelled" | "auth_missing" | "request_failed" | "player_missing" | "player_failed" | "played";

export type SpeechResult =
  | { readonly kind: "skip"; readonly code: OutcomeCode }
  | {
  readonly kind: "played";
  };

export interface StatusView {
  readonly message: string;
  readonly footer: string;
  readonly auth: "present" | "missing";
}

export interface BranchEntry {
  readonly id?: string;
  readonly type?: string;
  readonly message?: unknown;
}

export interface ControllerContext {
  readonly mode: string;
  readonly isIdle: () => boolean;
  readonly sessionManager: {
    getBranch(): readonly BranchEntry[];
  };
  readonly signal?: AbortSignal;
  readonly modelRegistry?: ProviderAuthContext["modelRegistry"];
}
