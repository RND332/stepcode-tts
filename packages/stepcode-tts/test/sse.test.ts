import test from "node:test";
import assert from "node:assert/strict";
import { createSseDecoder, type SseEvent } from "../src/sse.ts";

function frame(type: string, payload: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function audioBytes(events: readonly SseEvent[]): readonly number[] {
  const event = events[0];
  if (event?.kind !== "audio") assert.fail(`expected audio, got ${JSON.stringify(event)}`);
  return Array.from(event.bytes);
}

test("SSE decoder assembles frames split at arbitrary chunk boundaries", () => {
  const wire = frame("speech.audio.delta", { type: "speech.audio.delta", delta: "AAECAw==" });
  const decoder = createSseDecoder();
  const events: SseEvent[] = [];
  for (const character of wire) events.push(...decoder.push(character));
  assert.deepEqual(audioBytes(events), [0, 1, 2, 3]);
  assert.deepEqual(decoder.end(), [{ kind: "error", code: "incomplete_stream" }]);
});

test("SSE decoder handles CRLF, comments, and multi-line data", () => {
  const decoder = createSseDecoder();
  const wire = ": comment\r\nevent: speech.audio.delta\r\ndata: {\"type\":\"speech.audio.delta\",\r\ndata: \"delta\":\"AAECAw==\"}\r\n\r\n";
  const events: SseEvent[] = [];
  events.push(...decoder.push(": comment\r\nevent: speech.audio.delta\r\ndata: {\"type\":\"speech.audio.delta\",\r"));
  events.push(...decoder.push("\ndata: \"delta\":\"AAECAw==\"}\r"));
  events.push(...decoder.push("\n\r\n"));
  assert.equal(wire.length > 0, true);
  assert.deepEqual(audioBytes(events), [0, 1, 2, 3]);
});

test("SSE decoder accepts event-field types and ignores unknown events", () => {
  const decoder = createSseDecoder();
  assert.deepEqual(decoder.push(frame("speech.unknown", { value: 1 })), []);
  const events = decoder.push(frame("speech.audio.delta", { delta: "AAE=" }));
  assert.deepEqual(audioBytes(events), [0, 1]);
});

test("SSE decoder treats DONE and speech.audio.done as terminal and idempotent", () => {
  for (const terminal of ["data: [DONE]\n\n", frame("speech.audio.done", { type: "speech.audio.done" })]) {
    const decoder = createSseDecoder();
    assert.deepEqual(decoder.push(terminal), [{ kind: "done" }]);
    assert.deepEqual(decoder.push(frame("speech.audio.delta", { delta: "AAE=" })), []);
    assert.deepEqual(decoder.end(), []);
  }
});

test("SSE decoder returns audio events before a terminal event in one chunk", () => {
  const decoder = createSseDecoder();
  const events = decoder.push(
    frame("speech.audio.delta", { type: "speech.audio.delta", delta: "AAE=" }) + "data: [DONE]\n\n",
  );
  assert.deepEqual(events.map((event) => event.kind), ["audio", "done"]);
  assert.deepEqual(audioBytes(events.slice(0, 1)), [0, 1]);
});

test("SSE decoder maps malformed JSON and shapes to invalid_stream", () => {
  for (const wire of ["data: not-json\n\n", "data: []\n\n", "data: {\"type\":4}\n\n"]) {
    const decoder = createSseDecoder();
    assert.deepEqual(decoder.push(wire), [{ kind: "error", code: "invalid_stream" }]);
    assert.deepEqual(decoder.push("data: [DONE]\n\n"), []);
    assert.deepEqual(decoder.end(), []);
  }
});

test("SSE decoder strictly validates base64 and PCM sample alignment", () => {
  for (const delta of [undefined, 4, "", "AAE", "AA$=", "AA=A", "AB==", "AAEC"]) {
    const decoder = createSseDecoder();
    const payload = delta === undefined ? { type: "speech.audio.delta" } : { type: "speech.audio.delta", delta };
    assert.deepEqual(decoder.push(frame("speech.audio.delta", payload)), [{ kind: "error", code: "invalid_audio_chunk" }]);
  }
});

test("SSE decoder maps upstream audio errors without retaining their message", () => {
  const decoder = createSseDecoder();
  const events = decoder.push(frame("speech.audio.error", { type: "speech.audio.error", message: "upstream secret" }));
  assert.deepEqual(events, [{ kind: "error", code: "invalid_stream" }]);
  assert.equal(JSON.stringify(events).includes("upstream secret"), false);
  assert.deepEqual(decoder.end(), []);
});

test("SSE decoder reports an incomplete stream once", () => {
  const decoder = createSseDecoder();
  assert.deepEqual(decoder.push("data: {\"type\":\"speech.audio.delta\""), []);
  assert.deepEqual(decoder.end(), [{ kind: "error", code: "incomplete_stream" }]);
  assert.deepEqual(decoder.end(), []);
  assert.deepEqual(decoder.push("\n\n"), []);
});
