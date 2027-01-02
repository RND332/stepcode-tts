import test from "node:test";
import assert from "node:assert/strict";
import { executeTtsCommand, type CommandController, type CommandUi, type NoticeType } from "../src/commands.ts";
import { MESSAGES, settingsMenuChoices, voiceChoices } from "../src/messages.ts";
import type { CommandResult, ControllerContext, StatusView, TestResult } from "../src/types.ts";
import { fakeHost } from "./helpers.ts";

const baseStatus: StatusView = {
  enabled: false,
  eligibility: { kind: "blocked", reason: "disabled" },
  activity: { kind: "idle", queued: 0 },
  lastOutcome: { kind: "none" },
  auth: "present",
  settingsHealth: { kind: "ok" },
  voice: "vibrant-youth",
  playerCommand: "ffplay",
  settingsPath: "/trusted/stepcode-tts.json",
};

interface Notice { readonly message: string; readonly type: NoticeType | undefined }

function fixture(initial: Partial<StatusView> = {}) {
  let status: StatusView = { ...baseStatus, ...initial };
  const notices: Notice[] = [];
  const selects: Array<{ readonly title: string; readonly options: readonly string[] }> = [];
  const selectResponses: Array<string | undefined> = [];
  const confirmResponses: boolean[] = [];
  const inputResponses: Array<string | undefined> = [];
  const confirmations: Array<{ readonly title: string; readonly message: string }> = [];
  const inputs: Array<{ readonly title: string; readonly placeholder: string | undefined }> = [];
  const enabledCalls: boolean[] = [];
  const voiceCalls: string[] = [];
  const testCalls: string[] = [];
  const stopCalls: Array<"user" | "preview" | undefined> = [];
  const testResults: CommandResult<TestResult>[] = [];
  let statusCalls = 0;
  const ui: CommandUi = {
    notify: (message, type) => { notices.push({ message, type }); },
    select: async (title, options) => { selects.push({ title, options }); return selectResponses.shift(); },
    confirm: async (title, message) => { confirmations.push({ title, message }); return confirmResponses.shift() ?? false; },
    input: async (title, placeholder) => { inputs.push({ title, placeholder }); return inputResponses.shift(); },
  };
  const controller: CommandController = {
    status: async () => { statusCalls++; return status; },
    setEnabled: async (enabled) => {
      enabledCalls.push(enabled);
      const changed = status.enabled !== enabled;
      status = { ...status, enabled, eligibility: enabled ? { kind: "eligible" } : { kind: "blocked", reason: "disabled" } };
      return { ok: true, value: { enabled, changed, stopped: 0, cleared: 0 } };
    },
    setVoice: async (voice) => {
      voiceCalls.push(voice);
      const changed = status.voice !== voice;
      status = { ...status, voice };
      return { ok: true, value: { voice, changed } };
    },
    test: (phrase) => { testCalls.push(phrase); return testResults.shift() ?? { ok: true, value: { started: true } }; },
    stop: (reason) => {
      stopCalls.push(reason);
      status = { ...status, activity: { kind: "idle", queued: 0 } };
      return { stopped: 1, cleared: 2 };
    },
  };
  return {
    controller, ui, notices, selects, selectResponses, confirmResponses, inputResponses, confirmations, inputs,
    enabledCalls, voiceCalls, testCalls, stopCalls, testResults,
    status: () => status,
    statusCalls: () => statusCalls,
    setStatus: (next: StatusView) => { status = next; },
  };
}

async function run(args: string, f: ReturnType<typeof fixture>, ctx: ControllerContext = fakeHost().ctx): Promise<void> {
  await executeTtsCommand(args, ctx, { controller: f.controller, ui: f.ui });
}

test("existing commands remain compatible and help includes settings", async () => {
  const f = fixture();
  await run("", f);
  await run("on", f);
  await run("off", f);
  await run("stop", f);
  await run("test Private phrase.", f);
  await run("voice direct-voice", f);
  await run("help", f);
  await run("unknown", f);
  assert.deepEqual(f.enabledCalls, [true, false]);
  assert.deepEqual(f.testCalls, ["Private phrase."]);
  assert.deepEqual(f.voiceCalls, ["direct-voice"]);
  assert.deepEqual(f.stopCalls, ["user"]);
  assert.equal(f.notices.at(-2)?.message.includes("/tts settings"), true);
  assert.equal(f.notices.at(-1)?.message, MESSAGES.unknownCommand);
  assert.equal(JSON.stringify(f.notices).includes("Private phrase"), false);
});

test("voice picker marks exactly one current official voice and never previews", async () => {
  const f = fixture();
  const current = voiceChoices("vibrant-youth").find((entry) => entry.label.includes("[current]"));
  assert.ok(current);
  f.selectResponses.push(current.label);
  await run("voice", f);
  assert.deepEqual(f.voiceCalls, ["vibrant-youth"]);
  assert.equal(f.testCalls.length, 0);
  const options = f.selects[0]?.options ?? [];
  assert.equal(options.filter((option) => option.includes("[current]")).length, 1);
});

test("custom current voice is marked and custom input cancellation never writes", async () => {
  const f = fixture({ voice: "my-custom-voice" });
  const current = voiceChoices("my-custom-voice").find((entry) => entry.label.includes("[current]"));
  assert.ok(current);
  f.selectResponses.push(current.label);
  await run("voice", f);
  assert.deepEqual(f.voiceCalls, ["my-custom-voice"]);

  const custom = voiceChoices("my-custom-voice").find((entry) => entry.label === MESSAGES.customVoiceOption);
  assert.ok(custom);
  f.selectResponses.push(custom.label);
  await run("voice", f);
  assert.equal(f.inputs.at(-1)?.title, MESSAGES.customVoiceTitle);
  assert.deepEqual(f.voiceCalls, ["my-custom-voice"]);
  assert.equal(f.testCalls.length, 0);
});

test("custom voice input saves the entered ID without previewing", async () => {
  const f = fixture();
  const custom = voiceChoices("vibrant-youth").find((entry) => entry.label === MESSAGES.customVoiceOption);
  assert.ok(custom);
  f.selectResponses.push(custom.label);
  f.inputResponses.push("entered-voice");
  await run("voice", f);
  assert.deepEqual(f.voiceCalls, ["entered-voice"]);
  assert.equal(f.testCalls.length, 0);
});

test("settings menu loops with fresh status after toggling", async () => {
  const f = fixture();
  const firstToggle = settingsMenuChoices(f.status()).find((entry) => entry.action === "toggle");
  const done = settingsMenuChoices(f.status()).find((entry) => entry.action === "done");
  assert.ok(firstToggle && done);
  f.selectResponses.push(firstToggle.label, done.label);
  await run("settings", f);
  assert.deepEqual(f.enabledCalls, [true]);
  assert.equal(f.statusCalls(), 3);
  assert.equal(f.selects.length, 2);
  assert.equal(f.selects[1]?.options.some((option) => option.startsWith("Auto-speech: On")), true);
  assert.equal(f.testCalls.length, 0);
});

test("settings menu shows player, auth, path, status, conditional stop, and Done", async () => {
  const f = fixture({ activity: { kind: "speaking", source: "preview", queued: 2 } });
  const choices = settingsMenuChoices(f.status());
  for (const action of ["player", "auth", "path", "status", "stop", "done"] as const) {
    assert.equal(choices.some((entry) => entry.action === action), true, action);
  }
  const stop = choices.find((entry) => entry.action === "stop");
  const done = choices.find((entry) => entry.action === "done");
  assert.ok(stop && done);
  f.selectResponses.push(stop.label, done.label);
  await run("settings", f);
  assert.deepEqual(f.stopCalls, ["user"]);
  assert.equal(f.notices.some((notice) => notice.message.includes("Stopped 1 active speech and cleared 2 queued.")), true);
});

test("busy preview asks confirmation and only stops after approval before retrying", async () => {
  const f = fixture();
  f.testResults.push({ ok: false, code: "busy" }, { ok: true, value: { started: true } });
  f.confirmResponses.push(false);
  await run("test Preview phrase.", f);
  assert.deepEqual(f.testCalls, ["Preview phrase."]);
  assert.equal(f.stopCalls.length, 0);

  f.testResults.unshift({ ok: false, code: "busy" });
  f.confirmResponses.push(true);
  await run("test Preview phrase.", f);
  assert.deepEqual(f.testCalls, ["Preview phrase.", "Preview phrase.", "Preview phrase."]);
  assert.deepEqual(f.stopCalls, ["preview"]);
  assert.deepEqual(f.confirmations[1], { title: MESSAGES.previewConfirmTitle, message: MESSAGES.previewConfirmMessage });
});

test("settings and voice pickers fail safely without a TUI", async () => {
  const f = fixture();
  const ctx = { ...fakeHost().ctx, hasUI: false };
  await run("settings", f, ctx);
  await run("voice", f, ctx);
  assert.equal(f.selects.length, 0);
  assert.equal(f.notices[0]?.message, MESSAGES.settingsUnavailable);
  assert.equal(f.notices[1]?.message, MESSAGES.voicePickerUnavailable);
});

test("settings and voice pickers require TUI mode even when hasUI is true", async () => {
  for (const mode of ["rpc", "print"]) {
    const f = fixture();
    const ctx = { ...fakeHost().ctx, mode, hasUI: true };
    await run("settings", f, ctx);
    await run("voice", f, ctx);
    assert.equal(f.selects.length, 0);
    assert.equal(f.statusCalls(), 1);
    assert.equal(f.notices[0]?.message, MESSAGES.settingsUnavailable);
    assert.equal(f.notices[1]?.message, MESSAGES.voicePickerUnavailable);
  }
});

test("enable reports saved state and warns when authentication is missing", async () => {
  const f = fixture({ auth: "missing" });
  await run("on", f);
  assert.equal(f.notices[0]?.message, "Auto-speech enabled.");
  assert.equal(f.notices[1]?.type, "warning");
  assert.equal(f.notices[1]?.message.includes("authentication is missing"), true);
});

test("unexpected command failures use fixed recovery guidance", async () => {
  const f = fixture();
  f.controller.status = async () => { throw new Error("PRIVATE-OS-ERROR"); };
  await run("status", f);
  assert.deepEqual(f.notices, [{ message: MESSAGES.unexpected, type: "error" }]);
  assert.equal(MESSAGES.unexpected.includes("/tts stop"), true);
});
