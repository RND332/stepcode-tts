import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authFromEnv } from "../src/auth.ts";
import { SpeechError, type synthesizeStream } from "../src/client.ts";
import { createController, type ControllerPorts } from "../src/controller.ts";
import { failureMessage, MESSAGES } from "../src/messages.ts";
import type { playPcmStream } from "../src/player.ts";
import { createSettingsStore, SettingsStoreError } from "../src/settings.ts";
import type { StatusView, TranscriptView } from "../src/types.ts";
import { assistant, cleanup, deferred, fakeHost, tempDir, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function startEvent(message = assistant("")) { return { message }; }
function textDelta(delta: string, contentIndex = 0) { return { assistantMessageEvent: { type: "text_delta", contentIndex, delta } }; }
function updateEvent(type: string, delta: string, contentIndex = 0) { return { assistantMessageEvent: { type, contentIndex, delta } }; }
function endEvent(message: unknown) { return { message }; }

async function fixture(options: { enabled?: boolean; settingsText?: string; ports?: Partial<ControllerPorts> } = {}) {
  const dir = await tempDir("controller-");
  await writeFile(join(dir, "stepcode-tts.json"), options.settingsText ?? JSON.stringify({ enabled: options.enabled ?? true }));
  const settings = createSettingsStore(dir);
  const requests: Parameters<typeof synthesizeStream>[0][] = [];
  const played: Uint8Array[][] = [];
  const views: TranscriptView[] = [];
  const statuses: StatusView[] = [];
  const notices: string[] = [];
  const ports: ControllerPorts = {
    settings,
    resolveAuth: async () => authFromEnv({ STEPFUN_API_KEY: "private-auth" }),
    synthesizeStream: async function* (request) {
      requests.push(request);
      yield new Uint8Array([1, 2]);
    },
    playPcmStream: async ({ chunks }) => {
      const bytes: Uint8Array[] = [];
      for await (const chunk of chunks) bytes.push(chunk);
      played.push(bytes);
      return { kind: "played" };
    },
    clock: { now: () => 0 },
    onTranscript: (view) => { views.push(view); },
    onView: (view) => { statuses.push(view); },
    onNotify: (message) => { notices.push(message); },
    ...options.ports,
  };
  const controller = createController(ports);
  cleanups.push(async () => { await controller.shutdown(); await cleanup(dir); });
  const host = fakeHost();
  await controller.startSession(host.ctx);
  return { settings, ports, requests, played, views, statuses, notices, controller, host };
}

test("streamed phrases play FIFO and the final message is not replayed", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("First sentence. Sec"), f.host.ctx);
  await waitFor(() => f.requests.length === 1, "first phrase synthesis");
  f.controller.messageUpdate(textDelta("ond sentence."), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("First sentence. Second sentence.")), f.host.ctx);
  await waitFor(() => f.played.length === 2, "two phrase playbacks");
  assert.deepEqual(f.requests.map((request) => request.text), ["First sentence.", "Second sentence."]);
  assert.equal(f.views.at(-1)?.spokenEnd, f.views.at(-1)?.text.length);
});

test("playback progress emits partial-word highlight offsets", async (t) => {
  const f = await fixture({ ports: {
    synthesizeStream: async function* () {
      yield new Uint8Array(48_000);
    },
    playPcmStream: async ({ chunks, onProgress }) => {
      for await (const _chunk of chunks) void _chunk;
      onProgress?.({ playedMs: 100, bufferedMs: 1000 });
      return { kind: "played" };
    },
  } });
  t.after(() => f.controller.shutdown());
  f.controller.messageUpdate(textDelta("Hello world. "), f.host.ctx);
  await waitFor(() => f.views.some((entry) => entry.spokenEnd > 0 && entry.spokenEnd < entry.text.length), "partial progress playback");
  const partial = f.views.find((entry) => entry.spokenEnd > 0 && entry.spokenEnd < entry.text.length);
  assert.ok(partial);
  assert.equal(partial.text, "Hello world.");
  assert.equal(f.views.at(-1)?.spokenEnd, f.views.at(-1)?.text.length);
});

test("streaming timing never completes a phrase before synthesis finishes", async (t) => {
  const observed: TranscriptView[] = [];
  const f = await fixture({ ports: {
    synthesizeStream: async function* () {
      yield new Uint8Array(48_000);
      yield new Uint8Array(48_000);
    },
    playPcmStream: async ({ chunks, onProgress }) => {
      const iterator = chunks[Symbol.asyncIterator]();
      await iterator.next();
      onProgress?.({ playedMs: 1000, bufferedMs: 1000 });
      await iterator.next();
      await iterator.next();
      onProgress?.({ playedMs: 2000, bufferedMs: 2000 });
      return { kind: "played" };
    },
    onTranscript: (view) => { observed.push(view); },
  } });
  t.after(() => f.controller.shutdown());
  f.controller.messageUpdate(textDelta("中文。 "), f.host.ctx);
  await waitFor(() => observed.at(-1)?.spokenEnd === observed.at(-1)?.text.length, "timed playback");
  assert.ok(observed.some((view) => view.spokenEnd > 0 && view.spokenEnd < view.text.length));
  assert.equal(observed.at(-1)?.spokenEnd, observed.at(-1)?.text.length);
});

test("non-streaming message_end fallback speaks final text once", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  f.controller.messageEnd(endEvent(assistant("Fallback sentence.")), f.host.ctx);
  await waitFor(() => f.played.length === 1, "fallback playback");
  assert.deepEqual(f.requests.map((request) => request.text), ["Fallback sentence."]);
});

test("thinking, tool calls, user messages, and mixed blocks are not spoken", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(updateEvent("thinking_delta", "PRIVATE-REASONING"), f.host.ctx);
  f.controller.messageUpdate(updateEvent("toolcall_delta", '{"PRIVATE":true}'), f.host.ctx);
  f.controller.messageUpdate(textDelta("Visible text."), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("Visible text.", { content: [
    { type: "thinking", thinking: "PRIVATE-REASONING" },
    { type: "text", text: "Visible text." },
    { type: "toolCall", id: "tool", name: "x", arguments: {} },
  ] })), f.host.ctx);
  f.controller.messageStart(startEvent({ role: "user", content: [{ type: "text", text: "Do not speak." }] }), f.host.ctx);
  f.controller.messageUpdate(textDelta("Do not speak."), f.host.ctx);
  await waitFor(() => f.played.length === 1, "visible playback");
  assert.deepEqual(f.requests.map((request) => request.text), ["Visible text."]);
  assert.equal(JSON.stringify(f.views).includes("PRIVATE"), false);
});

test("disabled auto-speech stays silent while test works", async (t) => {
  const f = await fixture({ enabled: false });
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("Silent sentence."), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("Silent sentence.")), f.host.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.controller.test("Test phrase.", f.host.ctx), { ok: true, value: { started: true } });
  await waitFor(() => f.played.length === 1, "test playback");
  assert.deepEqual(f.requests.map((request) => request.text), ["Test phrase."]);
});

test("stop aborts active synthesis and clears queued phrases", async (t) => {
  const response = deferred<void>();
  let calls = 0;
  const f = await fixture({ ports: {
    synthesizeStream: async function* () {
      calls++;
      await response.promise;
      yield new Uint8Array([1, 2]);
    },
  } });
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("First sentence. Second sentence."), f.host.ctx);
  await waitFor(() => calls === 1, "active synthesis");
  const stopped = f.controller.stop();
  response.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(stopped, { stopped: 1, cleared: 0 });
  assert.equal(calls, 1);
  assert.equal(f.played.length, 0);
  assert.equal(f.views.at(-1)?.state, "stopped");
});

test("branch changes cancel active speech and prevent playback", async (t) => {
  const response = deferred<void>();
  let calls = 0;
  const f = await fixture({ ports: {
    synthesizeStream: async function* () {
      calls++;
      await response.promise;
      yield new Uint8Array([1, 2]);
    },
  } });
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("Branch sentence."), f.host.ctx);
  await waitFor(() => calls === 1, "active synthesis");
  f.host.append({ id: "branch-change", type: "custom" });
  f.controller.invalidate();
  response.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.played.length, 0);
});

test("a failed phrase does not discard later queued phrases", async (t) => {
  let calls = 0;
  const f = await fixture({ ports: {
    synthesizeStream: async function* () {
      calls++;
      if (calls === 1) throw new SpeechError("upstream_error");
      yield new Uint8Array([1, 2]);
    },
  } });
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("First sentence. Second sentence."), f.host.ctx);
  await waitFor(() => f.played.length === 1, "second phrase playback");
  assert.equal(calls, 2);
  assert.equal(f.notices.includes(failureMessage("upstream_failure")), true);
});

test("replies over the speech limit keep the eligible prefix and skip the tail", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("word ".repeat(2000)), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("word ".repeat(2000))), f.host.ctx);
  await waitFor(() => f.played.length === 8, "limited prefix playback");
  assert.equal(f.requests.length, 8);
  assert.ok(f.requests.every((request) => Array.from(request.text).length <= 1000));
  assert.equal(f.notices.includes(MESSAGES.replyTooLong), true);
});

test("status reports fixed auth state and runtime messages never contain private data", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  const status = await f.controller.status(f.host.ctx);
  assert.equal(status.auth, "present");
  assert.equal(status.settingsPath.endsWith("stepcode-tts.json"), true);
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("PRIVATE-REPLY-MARKER"), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("PRIVATE-REPLY-MARKER")), f.host.ctx);
  await waitFor(() => f.played.length === 1, "private playback");
  assert.equal(JSON.stringify(f.views).includes("PRIVATE-REPLY-MARKER"), true);
  const visible = JSON.stringify({ statuses: f.statuses, notices: f.notices });
  for (const marker of ["PRIVATE-REPLY-MARKER", "private-auth", "-nodisp", "pipe:0"]) assert.equal(visible.includes(marker), false, marker);
});

test("status exposes structured facts and settings health without presentation strings", async () => {
  const f = await fixture({ settingsText: '{"enabled":true,"voice":"custom-voice","player":{"command":"safe-player","args":["--private-arg"]}}' });
  const status = await f.controller.status(f.host.ctx);
  assert.equal(status.enabled, true);
  assert.deepEqual(status.eligibility, { kind: "eligible" });
  assert.deepEqual(status.activity, { kind: "idle", queued: 0 });
  assert.deepEqual(status.lastOutcome, { kind: "none" });
  assert.equal(status.auth, "present");
  assert.deepEqual(status.settingsHealth, { kind: "ok" });
  assert.equal(status.voice, "custom-voice");
  assert.equal(status.playerCommand, "safe-player");
  assert.equal(status.settingsPath, f.settings.filePath);
  assert.equal(JSON.stringify(status).includes("--private-arg"), false);
  assert.equal("message" in status, false);
  assert.equal("footer" in status, false);
});

test("malformed settings block eligibility but remain inspectable", async () => {
  const f = await fixture({ settingsText: '{"enabled":"yes"}' });
  const status = await f.controller.status(f.host.ctx);
  assert.deepEqual(status.settingsHealth, { kind: "malformed", detail: "enabled" });
  assert.deepEqual(status.eligibility, { kind: "blocked", reason: "settings_invalid" });
  assert.equal(status.enabled, false);
  assert.deepEqual(await f.controller.setEnabled(true), { ok: false, code: "settings_malformed" });
  assert.equal(await readFile(f.settings.filePath, "utf8"), '{"enabled":"yes"}');
});

test("idle stop preserves the completed outcome and transcript highlights", async () => {
  let clears = 0;
  const f = await fixture({ ports: { onClearTranscript: () => { clears++; } } });
  clears = 0;
  f.controller.test("Completed preview.", f.host.ctx);
  await waitFor(() => f.played.length === 1, "completed preview");
  await waitFor(() => f.statuses.at(-1)?.lastOutcome.kind === "played", "played outcome");
  const before = f.statuses.at(-1);
  assert.deepEqual(f.controller.stop(), { stopped: 0, cleared: 0 });
  assert.deepEqual(f.statuses.at(-1), before);
  assert.equal(clears, 0);
  assert.equal(f.views.at(-1)?.spokenEnd, f.views.at(-1)?.text.length);
});

test("busy preview does not clear active speech and a later preview preserves completed highlights", async () => {
  const response = deferred<void>();
  let clears = 0;
  let requests = 0;
  const f = await fixture({ ports: {
    synthesizeStream: async function* () { requests++; await response.promise; yield new Uint8Array([1]); },
    onClearTranscript: () => { clears++; },
  } });
  clears = 0;
  try {
    assert.deepEqual(f.controller.test("First preview.", f.host.ctx), { ok: true, value: { started: true } });
    await waitFor(() => requests === 1, "active preview");
    assert.deepEqual(f.controller.test("Second preview.", f.host.ctx), { ok: false, code: "busy" });
    assert.equal(requests, 1);
    assert.deepEqual(f.controller.stop("preview"), { stopped: 1, cleared: 0 });
    response.resolve();
    await waitFor(() => f.statuses.at(-1)?.activity.kind === "idle", "stopped preview");
    assert.deepEqual(f.controller.test("Third preview.", f.host.ctx), { ok: true, value: { started: true } });
    await waitFor(() => f.played.length === 1, "retried preview");
    assert.equal(clears, 0);
  } finally {
    response.resolve();
  }
});

test("disable saves before stopping active speech", async () => {
  const response = deferred<void>();
  let requests = 0;
  const f = await fixture({ ports: {
    synthesizeStream: async function* () { requests++; await response.promise; yield new Uint8Array([1]); },
  } });
  try {
    f.controller.test("Active preview.", f.host.ctx);
    await waitFor(() => requests === 1, "active preview");
    const result = await f.controller.setEnabled(false);
    assert.deepEqual(result, { ok: true, value: { enabled: false, changed: true, stopped: 1, cleared: 0 } });
    assert.equal(f.settings.snapshot().enabled, false);
    assert.deepEqual(f.statuses.at(-1)?.lastOutcome, { kind: "cancelled", reason: "disabled" });
  } finally {
    response.resolve();
  }
});

test("disable while already off still reports stopped preview speech", async () => {
  const response = deferred<void>();
  let requests = 0;
  const f = await fixture({ enabled: false, ports: {
    synthesizeStream: async function* () { requests++; await response.promise; yield new Uint8Array([1]); },
  } });
  try {
    f.controller.test("Active preview.", f.host.ctx);
    await waitFor(() => requests === 1, "active preview");
    assert.deepEqual(await f.controller.setEnabled(false), { ok: true, value: { enabled: false, changed: false, stopped: 1, cleared: 0 } });
  } finally {
    response.resolve();
  }
});

test("failed disable leaves active speech and the enabled snapshot unchanged", async () => {
  const response = deferred<void>();
  let requests = 0;
  const base = await fixture({ ports: {
    synthesizeStream: async function* () { requests++; await response.promise; yield new Uint8Array([1]); },
  } });
  const controller = createController({
    settings: { ...base.settings, setEnabled: async () => { throw new SettingsStoreError("save_failed"); } },
    resolveAuth: async () => authFromEnv({ STEPFUN_API_KEY: "private-auth" }),
    synthesizeStream: base.ports.synthesizeStream,
    playPcmStream: base.ports.playPcmStream,
  });
  cleanups.push(() => controller.shutdown());
  await controller.startSession(base.host.ctx);
  try {
    controller.test("Still active.", base.host.ctx);
    await waitFor(() => requests === 1, "active preview");
    assert.deepEqual(await controller.setEnabled(false), { ok: false, code: "save_failed" });
    assert.equal(base.settings.snapshot().enabled, true);
    response.resolve();
    await waitFor(() => base.played.length === 1, "speech continues after failed save");
  } finally {
    response.resolve();
  }
});

test("voice changes save only and queued phrases keep their captured voice", async () => {
  const response = deferred<void>();
  const f = await fixture({ ports: {
    synthesizeStream: async function* (request) {
      f.requests.push(request);
      if (f.requests.length === 1) await response.promise;
      yield new Uint8Array([1]);
    },
  } });
  try {
    f.controller.messageUpdate(textDelta("First sentence. "), f.host.ctx);
    await waitFor(() => f.requests.length === 1, "first phrase");
    f.controller.messageEnd(endEvent(assistant("First sentence. Second sentence.")), f.host.ctx);
    assert.deepEqual(await f.controller.setVoice("next-voice"), { ok: true, value: { voice: "next-voice", changed: true } });
    response.resolve();
    await waitFor(() => f.played.length === 2, "both phrases");
    assert.deepEqual(f.requests.map((request) => request.voice), ["elegantgentle-female", "elegantgentle-female"]);
  } finally {
    response.resolve();
  }
});

test("enable and voice changes compare against freshly loaded settings", async () => {
  const f = await fixture({ enabled: false });
  await writeFile(f.settings.filePath, '{"enabled":true,"voice":"external-voice"}');
  assert.deepEqual(await f.controller.setEnabled(true), { ok: true, value: { enabled: true, changed: false, stopped: 0, cleared: 0 } });
  assert.deepEqual(await f.controller.setVoice("external-voice"), { ok: true, value: { voice: "external-voice", changed: false } });
});

test("test rejects non-TUI and invalid phrases without starting speech", async () => {
  const f = await fixture();
  assert.deepEqual(f.controller.test("Valid phrase.", { ...f.host.ctx, mode: "rpc" }), { ok: false, code: "not_tui" });
  assert.deepEqual(f.controller.test("```\ncode\n```", f.host.ctx), { ok: false, code: "invalid_phrase" });
  assert.equal(f.requests.length, 0);
});

test("client failures map to detailed fixed outcomes and notifications", async () => {
  const cases = [
    ["auth_missing", "auth_missing"], ["auth_error", "auth_rejected"], ["rate_limited", "rate_limited"],
    ["timeout", "timeout"], ["network_error", "network_error"], ["http_error", "request_rejected"],
    ["upstream_error", "upstream_failure"], ["invalid_audio", "invalid_audio"], ["empty_response", "invalid_audio"],
    ["invalid_stream", "invalid_audio"], ["incomplete_stream", "invalid_audio"], ["invalid_audio_chunk", "invalid_audio"],
    ["response_too_large", "response_too_large"],
  ] as const;
  for (const [clientCode, expected] of cases) {
    const f = await fixture({ ports: { synthesizeStream: async function* () { throw new SpeechError(clientCode); } } });
    f.controller.test("Private speech text.", f.host.ctx);
    await waitFor(() => f.notices.length === 1, `${clientCode} notification`);
    assert.equal(f.notices[0], failureMessage(expected));
    assert.deepEqual(f.statuses.at(-1)?.lastOutcome, { kind: "failed", code: expected });
    if (expected === "auth_rejected") assert.equal(f.statuses.at(-1)?.auth, "rejected");
    assert.equal(JSON.stringify({ statuses: f.statuses, notices: f.notices }).includes("Private speech text"), false);
  }
});

test("rejected authentication remains visible after status refresh", async () => {
  const f = await fixture({ ports: { synthesizeStream: async function* () { throw new SpeechError("auth_error"); } } });
  f.controller.test("Rejected auth preview.", f.host.ctx);
  await waitFor(() => f.statuses.at(-1)?.auth === "rejected", "rejected auth");
  const status = await f.controller.status(f.host.ctx);
  assert.equal(status.auth, "rejected");
});

test("player failures map to missing and failed player outcomes", async () => {
  for (const code of ["player_missing", "player_exit", "player_error"] as const) {
    const f = await fixture({ ports: { playPcmStream: async () => ({ kind: "error", code }) } });
    f.controller.test("Player preview.", f.host.ctx);
    await waitFor(() => f.notices.length === 1, `${code} notification`);
    const expected = code === "player_missing" ? "player_missing" : "player_failed";
    assert.equal(f.notices[0], failureMessage(expected, f.settings.filePath));
    assert.deepEqual(f.statuses.at(-1)?.lastOutcome, { kind: "failed", code: expected });
  }
});
