import test from "node:test";
import assert from "node:assert/strict";
import {
  enableMessage,
  failureMessage,
  footer,
  formatStatus,
  HELP,
  MESSAGES,
  settingsFailureMessage,
  settingsMenuChoices,
  voiceMessage,
  voiceChoices,
} from "../src/messages.ts";
import type { CommandFailureCode, StatusView } from "../src/types.ts";

const base: StatusView = {
  enabled: true,
  eligibility: { kind: "eligible" },
  activity: { kind: "idle", queued: 0 },
  lastOutcome: { kind: "none" },
  auth: "present",
  settingsHealth: { kind: "ok" },
  voice: "custom-voice",
  playerCommand: "safe-player",
  settingsPath: "/trusted/path/stepcode-tts.json",
};

test("status formatting includes every fact, fallback labels, and the exact trusted path", () => {
  const text = formatStatus(base);
  for (const expected of [
    "Auto-speech: On",
    "Eligibility: Eligible",
    "Activity: Idle, 0 queued",
    "Last outcome: None",
    "Authentication: Present",
    "Settings: OK",
    "Voice: Custom (custom-voice)",
    "Player command: safe-player",
    "Settings path: /trusted/path/stepcode-tts.json",
  ]) assert.equal(text.includes(expected), true, expected);
  assert.equal(text.includes("--private-player-arg"), false);
});

test("status marks malformed and unreadable values as fallbacks", () => {
  for (const settingsHealth of [{ kind: "malformed", detail: "json" }, { kind: "unreadable" }] as const) {
    const text = formatStatus({ ...base, settingsHealth });
    assert.equal(text.includes("Voice: Custom (custom-voice) (fallback)"), true);
    assert.equal(text.includes("Player command: safe-player (fallback)"), true);
  }
});

test("footer follows speaking, settings, failure, TUI, auth, on, and off priority", () => {
  assert.equal(footer({ ...base, activity: { kind: "speaking", source: "preview", queued: 1 } }), "tts speaking");
  assert.equal(footer({ ...base, activity: { kind: "speaking", source: "auto", queued: 0 }, settingsHealth: { kind: "malformed", detail: "json" } }), "tts speaking");
  assert.equal(footer({ ...base, settingsHealth: { kind: "unreadable" }, lastOutcome: { kind: "failed", code: "timeout" } }), "tts settings error");
  assert.equal(footer({ ...base, lastOutcome: { kind: "failed", code: "timeout" }, eligibility: { kind: "blocked", reason: "not_tui" } }), "tts error");
  assert.equal(footer({ ...base, eligibility: { kind: "blocked", reason: "not_tui" }, auth: "missing" }), "tts TUI only");
  assert.equal(footer({ ...base, auth: "missing" }), "tts auth needed");
  assert.equal(footer({ ...base, auth: "rejected" }), "tts auth needed");
  assert.equal(footer({ ...base, enabled: false, auth: "missing", lastOutcome: { kind: "failed", code: "timeout" } }), "tts off");
  assert.equal(footer(base), "tts on");
  assert.equal(footer({ ...base, enabled: false }), "tts off");
});

test("enable and voice messages report no-op side effects and later-phrase scope", () => {
  assert.equal(enableMessage({ enabled: false, changed: false, stopped: 1, cleared: 2 }), "Auto-speech is already off. Stopped 1 active speech and cleared 2 queued.");
  assert.equal(enableMessage({ enabled: false, changed: false, stopped: 0, cleared: 2 }), "Auto-speech is already off. Cleared 2 queued speech.");
  assert.equal(voiceMessage({ voice: "next-voice", changed: true }), "Voice saved as next-voice. New phrases will use it.");
});

test("failure messages are fixed, actionable, and contain no runtime data", () => {
  const codes: CommandFailureCode[] = [
    "auth_missing", "auth_rejected", "rate_limited", "timeout", "network_error", "request_rejected",
    "upstream_failure", "invalid_audio", "response_too_large", "player_missing", "player_failed",
    "busy", "not_tui", "stopped", "invalid_phrase", "invalid_voice", "settings_malformed",
    "settings_unreadable", "save_failed",
  ];
  for (const code of codes) {
    const message = failureMessage(code);
    assert.ok(message.length > 20);
    assert.equal(/PRIVATE|secret|token|password|EACCES|ENOENT/u.test(message), false, code);
  }
  assert.equal(failureMessage("player_failed").includes("args"), false);
  assert.equal(settingsFailureMessage("settings_malformed", base.settingsPath).includes(base.settingsPath), true);
});

test("voice choices mark exactly one current official or custom voice", () => {
  for (const current of ["vibrant-youth", "my-custom-voice"]) {
    const choices = voiceChoices(current);
    assert.equal(choices.filter((entry) => entry.label.includes("[current]")).length, 1);
    assert.equal(choices.find((entry) => entry.label.includes("[current]"))?.label.includes(current), true);
    assert.equal(choices.some((entry) => entry.label === MESSAGES.customVoiceOption), true);
  }
});

test("settings menu contains all required rows and only shows Stop when needed", () => {
  const idle = settingsMenuChoices(base);
  for (const action of ["toggle", "voice", "preview", "player", "auth", "path", "status", "done"] as const) {
    assert.equal(idle.some((entry) => entry.action === action), true, action);
  }
  assert.equal(idle.some((entry) => entry.action === "stop"), false);
  const active = settingsMenuChoices({ ...base, activity: { kind: "speaking", source: "auto", queued: 0 } });
  assert.equal(active.some((entry) => entry.action === "stop"), true);
  const queued = settingsMenuChoices({ ...base, activity: { kind: "idle", queued: 1 } });
  assert.equal(queued.some((entry) => entry.action === "stop"), true);
});

test("help documents the settings menu and every existing command", () => {
  for (const command of ["settings", "status", "on", "off", "stop", "test", "voice", "help"]) {
    assert.equal(HELP.includes(command), true, command);
  }
});
