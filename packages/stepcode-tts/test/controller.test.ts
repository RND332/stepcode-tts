import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authFromEnv } from "../src/auth.ts";
import { SpeechError, type synthesizeStream } from "../src/client.ts";
import { createController, type ControllerPorts } from "../src/controller.ts";
import type { playPcmStream } from "../src/player.ts";
import { createSettingsStore } from "../src/settings.ts";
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

async function fixture(options: { enabled?: boolean; ports?: Partial<ControllerPorts> } = {}) {
  const dir = await tempDir("controller-");
  await writeFile(join(dir, "stepcode-tts.json"), JSON.stringify({ enabled: options.enabled ?? true }));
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
  return { settings, requests, played, views, statuses, notices, controller, host };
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
  f.controller.test("Test phrase.", f.host.ctx);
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
  f.controller.stop();
  response.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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
  assert.equal(f.notices.includes("Speech failed."), true);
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
  assert.equal(f.notices.includes("Speech reply is too long."), true);
});

test("status reports fixed auth state and runtime messages never contain private data", async (t) => {
  const f = await fixture();
  t.after(() => f.controller.shutdown());
  const status = await f.controller.status(f.host.ctx);
  assert.equal(status.auth, "present");
  f.controller.messageStart(startEvent(), f.host.ctx);
  f.controller.messageUpdate(textDelta("PRIVATE-REPLY-MARKER"), f.host.ctx);
  f.controller.messageEnd(endEvent(assistant("PRIVATE-REPLY-MARKER")), f.host.ctx);
  await waitFor(() => f.played.length === 1, "private playback");
  assert.equal(JSON.stringify(f.views).includes("PRIVATE-REPLY-MARKER"), true);
  const visible = JSON.stringify({ statuses: f.statuses, notices: f.notices });
  for (const marker of ["PRIVATE-REPLY-MARKER", "private-auth", "stepcode-tts.json"]) assert.equal(visible.includes(marker), false, marker);
});
