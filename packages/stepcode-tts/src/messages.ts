import type { AuthState, CommandFailureCode, EnableResult, Eligibility, LastOutcome, SettingsHealth, SpeechFailureCode, StatusView, VoiceResult } from "./types.ts";
import { VOICES } from "./voices.ts";

export const HELP = [
  "/tts settings | Open TTS settings",
  "/tts status | Show readiness and effective configuration",
  "/tts on | off | Enable or disable auto-speech",
  "/tts stop | Stop active and queued speech",
  "/tts test [phrase] | Preview speech, even when auto-speech is off",
  "/tts voice [id] | Choose or set a voice without previewing",
  "/tts help | Show this help",
].join("\n");

export const MESSAGES = {
  commandDescription: "Control Step Code text-to-speech",
  unknownCommand: "Unknown TTS command. Use /tts help.",
  unexpected: "TTS command failed. Use /tts status, then retry. Use /tts stop to silence speech.",
  eventFailure: "TTS could not process the last speech event. Use /tts status, then /tts stop if speech must be silenced.",
  statusTitle: "TTS status",
  settingsTitle: "TTS settings",
  settingsUnavailable: "TTS settings are available only in the local TUI.",
  voiceTitle: "Select a StepAudio 3 voice",
  voicePickerUnavailable: "Voice picker unavailable. Use /tts voice <id>.",
  customVoiceOption: "Enter a custom voice ID...",
  customVoiceTitle: "Custom StepAudio 3 voice ID",
  customVoicePlaceholder: "voice-id",
  previewTitle: "Preview speech",
  defaultTestPhrase: "Step Code speech test.",
  previewConfirmTitle: "Speech is already active",
  previewConfirmMessage: "Stop current speech and start the preview?",
  previewStarted: "Speech preview started.",
  previewFinished: "Speech preview finished.",
  replyTooLong: "Speech stopped at the 8,000-character eligible text limit. The rest was not spoken.",
  transcriptChanged: "Speech text changed while streaming.",
  alreadyIdle: "Speech is already idle.",
  menuStatus: "Show detailed TTS status",
  menuDone: "Done",
} as const;

const FAILURE_MESSAGES: Record<SpeechFailureCode, string> = {
  auth_missing: "Speech authentication is missing. Sign in to Step or set STEPFUN_API_KEY.",
  auth_rejected: "StepFun rejected speech authentication. Sign in again or update STEPFUN_API_KEY.",
  rate_limited: "StepFun rate limited speech. Wait and try again.",
  timeout: "StepFun speech timed out. Try again.",
  network_error: "Could not reach StepFun speech. Check your network and try again.",
  request_rejected: "StepFun rejected the speech request. Check the selected voice and try again.",
  upstream_failure: "StepFun speech is temporarily unavailable. Try again later.",
  invalid_audio: "StepFun returned invalid audio. Try again later.",
  response_too_large: "StepFun speech response was too large. Try a shorter phrase.",
  player_missing: "Speech player is missing. Install FFmpeg/ffplay or configure player.command.",
  player_failed: "Speech player failed. Check player.command and local audio output.",
};

const COMMAND_FAILURE_MESSAGES: Record<CommandFailureCode, string> = {
  ...FAILURE_MESSAGES,
  busy: "Speech is already active. Stop it before previewing again.",
  not_tui: "Speech preview is available only in the local TUI.",
  stopped: "TTS is stopped for this session.",
  invalid_phrase: "Speech test phrase is invalid.",
  invalid_voice: "Voice identifier is invalid.",
  settings_malformed: "TTS settings are malformed. Fix the settings file; auto-speech remains off.",
  settings_unreadable: "TTS settings could not be read. Check file permissions; auto-speech remains off.",
  save_failed: "TTS settings could not be saved. Check file permissions and try again.",
};

export function failureMessage(code: CommandFailureCode, settingsPath?: string): string {
  if (code === "player_missing" && settingsPath) return `Speech player is missing. Install FFmpeg/ffplay or configure player.command in ${settingsPath}.`;
  if (code === "player_failed" && settingsPath) return `Speech player failed. Check player.command in ${settingsPath} and local audio output.`;
  return COMMAND_FAILURE_MESSAGES[code];
}

export function settingsFailureMessage(code: CommandFailureCode, path: string): string {
  if (code === "settings_malformed") return `TTS settings are malformed. Fix ${path}; auto-speech remains off.`;
  if (code === "settings_unreadable") return `TTS settings could not be read. Check permissions for ${path}; auto-speech remains off.`;
  if (code === "save_failed") return `TTS settings could not be saved. Check permissions for ${path} and try again.`;
  return failureMessage(code);
}

export function authLabel(auth: AuthState): string {
  switch (auth) {
    case "present": return "Present";
    case "missing": return "Missing";
    case "rejected": return "Rejected";
    case "unknown": return "Unknown";
  }
}

export function settingsHealthLabel(health: SettingsHealth): string {
  switch (health.kind) {
    case "ok": return "OK";
    case "missing": return "Missing, will be created on save";
    case "malformed": return "Malformed, changes are blocked";
    case "unreadable": return "Unreadable, changes are blocked";
  }
}

export function eligibilityLabel(eligibility: Eligibility): string {
  switch (eligibility.kind) {
    case "eligible": return "Eligible";
    case "blocked": return `Blocked, ${eligibility.reason.replaceAll("_", " ")}`;
  }
}

export function outcomeLabel(outcome: LastOutcome): string {
  switch (outcome.kind) {
    case "none": return "None";
    case "played": return `Played, ${outcome.source}`;
    case "cancelled": return `Cancelled, ${outcome.reason.replaceAll("_", " ")}`;
    case "failed": return `Failed, ${outcome.code.replaceAll("_", " ")}`;
  }
}

export function activityLabel(status: StatusView): string {
  if (status.activity.kind === "idle") return `Idle, ${status.activity.queued} queued`;
  return `Speaking ${status.activity.source}, ${status.activity.queued} queued`;
}

export function voiceLabel(voice: string): string {
  return VOICES.find((entry) => entry.id === voice)?.label ?? "Custom";
}

export function formatStatus(status: StatusView): string {
  const fallback = status.settingsHealth.kind === "malformed" || status.settingsHealth.kind === "unreadable";
  return [
    `Auto-speech: ${status.enabled ? "On" : "Off"}`,
    `Eligibility: ${eligibilityLabel(status.eligibility)}`,
    `Activity: ${activityLabel(status)}`,
    `Last outcome: ${outcomeLabel(status.lastOutcome)}`,
    `Authentication: ${authLabel(status.auth)}`,
    `Settings: ${settingsHealthLabel(status.settingsHealth)}`,
    `Voice: ${voiceLabel(status.voice)} (${status.voice})${fallback ? " (fallback)" : ""}`,
    `Player command: ${status.playerCommand || "Unavailable"}${fallback ? " (fallback)" : ""}`,
    `Settings path: ${status.settingsPath}`,
  ].join("\n");
}

export function footer(status: StatusView): string {
  if (status.activity.kind === "speaking") return "tts speaking";
  if (status.settingsHealth.kind === "malformed" || status.settingsHealth.kind === "unreadable") return "tts settings error";
  if (!status.enabled) return "tts off";
  if (status.lastOutcome.kind === "failed") return "tts error";
  if (status.eligibility.kind === "blocked" && status.eligibility.reason === "not_tui") return "tts TUI only";
  if (status.auth === "missing" || status.auth === "rejected") return "tts auth needed";
  return status.enabled ? "tts on" : "tts off";
}

export function enableMessage(result: EnableResult): string {
  const state = result.changed
    ? `Auto-speech ${result.enabled ? "enabled" : "disabled"}.`
    : `Auto-speech is already ${result.enabled ? "on" : "off"}.`;
  const stopped = result.stopped > 0
    ? ` Stopped ${result.stopped} active speech and cleared ${result.cleared} queued.`
    : result.cleared > 0 ? ` Cleared ${result.cleared} queued speech.` : "";
  return `${state}${stopped}`;
}

export function voiceMessage(result: VoiceResult): string {
  return result.changed ? `Voice saved as ${result.voice}. New phrases will use it.` : `Voice is already ${result.voice}.`;
}

export function stopMessage(stopped: number, cleared: number): string {
  if (stopped === 0 && cleared === 0) return MESSAGES.alreadyIdle;
  return `Stopped ${stopped} active speech and cleared ${cleared} queued.`;
}

export function readinessWarning(status: StatusView): string | undefined {
  if (status.eligibility.kind === "blocked" && status.eligibility.reason === "settings_invalid") return "Auto-speech is saved but blocked until the settings file is repaired.";
  if (status.eligibility.kind === "blocked" && status.eligibility.reason === "not_tui") return "Auto-speech is saved but runs only in the local TUI.";
  if (status.auth === "missing") return "Auto-speech is saved, but speech authentication is missing.";
  if (status.auth === "rejected") return "Auto-speech is saved, but StepFun rejected speech authentication.";
  return undefined;
}

export function voiceOptionLabel(id: string, label: string, current: string): string {
  return `${label} (${id})${id === current ? " [current]" : ""}`;
}

export type VoiceChoice =
  | { readonly kind: "voice"; readonly id: string }
  | { readonly kind: "custom" };

export function voiceChoices(current: string): ReadonlyArray<{ readonly choice: VoiceChoice; readonly label: string }> {
  const official: Array<{ readonly choice: VoiceChoice; readonly label: string }> = VOICES.map((entry) => ({
    choice: { kind: "voice", id: entry.id } satisfies VoiceChoice,
    label: voiceOptionLabel(entry.id, entry.label, current),
  }));
  if (!VOICES.some((entry) => entry.id === current)) {
    official.push({ choice: { kind: "voice", id: current }, label: voiceOptionLabel(current, "Custom", current) });
  }
  official.push({ choice: { kind: "custom" }, label: MESSAGES.customVoiceOption });
  return official;
}

export type SettingsMenuAction = "toggle" | "voice" | "preview" | "stop" | "player" | "auth" | "path" | "status" | "done";

export function settingsMenuChoices(status: StatusView): ReadonlyArray<{ readonly action: SettingsMenuAction; readonly label: string }> {
  const choices: Array<{ readonly action: SettingsMenuAction; readonly label: string }> = [
    { action: "toggle", label: `Auto-speech: ${status.enabled ? "On" : "Off"} (${status.enabled ? "turn off" : "turn on"})` },
    { action: "voice", label: `Voice: ${voiceLabel(status.voice)} (${status.voice}) (change)` },
    { action: "preview", label: MESSAGES.previewTitle },
  ];
  if (status.activity.kind === "speaking" || status.activity.queued > 0) choices.push({ action: "stop", label: "Stop speech" });
  choices.push(
    { action: "player", label: `Player command: ${status.playerCommand || "Unavailable"}` },
    { action: "auth", label: `Authentication: ${authLabel(status.auth)}` },
    { action: "path", label: `Settings path: ${status.settingsPath}` },
    { action: "status", label: `Status: ${activityLabel(status)}` },
    { action: "done", label: MESSAGES.menuDone },
  );
  return choices;
}

export function settingsMenuOptions(status: StatusView): string[] {
  return settingsMenuChoices(status).map((entry) => entry.label);
}

export function failureType(code: CommandFailureCode): "info" | "warning" | "error" {
  if (["busy", "not_tui", "stopped", "invalid_phrase", "invalid_voice", "rate_limited", "timeout", "network_error", "upstream_failure", "invalid_audio", "response_too_large"].includes(code)) return "warning";
  return "error";
}
