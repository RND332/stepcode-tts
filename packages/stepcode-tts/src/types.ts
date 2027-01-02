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

export interface TranscriptIdentity {
  readonly entryId?: string;
  readonly messageId?: string;
}

export interface TranscriptView extends TranscriptIdentity {
  readonly streamId?: number;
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

export type SettingsHealth =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | { readonly kind: "malformed"; readonly detail: string }
  | { readonly kind: "unreadable" };

export type AuthState = "unknown" | "present" | "missing" | "rejected";
export type EligibilityReason = "disabled" | "not_tui" | "stopped" | "settings_invalid";
export type Eligibility =
  | { readonly kind: "eligible" }
  | { readonly kind: "blocked"; readonly reason: EligibilityReason };
export type SpeechSource = "auto" | "preview";
export type Activity =
  | { readonly kind: "idle"; readonly queued: number }
  | { readonly kind: "speaking"; readonly source: SpeechSource; readonly queued: number };
export type SpeechFailureCode =
  | "auth_missing"
  | "auth_rejected"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "request_rejected"
  | "upstream_failure"
  | "invalid_audio"
  | "response_too_large"
  | "player_missing"
  | "player_failed";
export type StopReason = "user" | "input" | "disabled" | "preview" | "aborted" | "failed" | "session_end";
export type LastOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "played"; readonly source: SpeechSource }
  | { readonly kind: "cancelled"; readonly reason: StopReason }
  | { readonly kind: "failed"; readonly code: SpeechFailureCode };

export interface StatusView {
  readonly enabled: boolean;
  readonly eligibility: Eligibility;
  readonly activity: Activity;
  readonly lastOutcome: LastOutcome;
  readonly auth: AuthState;
  readonly settingsHealth: SettingsHealth;
  readonly voice: string;
  readonly playerCommand: string;
  readonly settingsPath: string;
}

export type CommandFailureCode =
  | SpeechFailureCode
  | "busy"
  | "not_tui"
  | "stopped"
  | "invalid_phrase"
  | "invalid_voice"
  | "settings_malformed"
  | "settings_unreadable"
  | "save_failed";

export type CommandResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: CommandFailureCode };

export interface EnableResult {
  readonly enabled: boolean;
  readonly changed: boolean;
  readonly stopped: number;
  readonly cleared: number;
}

export interface VoiceResult {
  readonly voice: string;
  readonly changed: boolean;
}

export type TestResult = { readonly started: true };

export interface StopResult {
  readonly stopped: number;
  readonly cleared: number;
}

export interface BranchEntry {
  readonly id?: string;
  readonly type?: string;
  readonly message?: unknown;
}

export interface ControllerContext {
  readonly mode: string;
  readonly hasUI?: boolean;
  readonly isIdle: () => boolean;
  readonly sessionManager: {
    getBranch(): readonly BranchEntry[];
  };
  readonly signal?: AbortSignal;
  readonly modelRegistry?: ProviderAuthContext["modelRegistry"];
}
