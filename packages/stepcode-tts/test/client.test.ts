import test from "node:test";
import assert from "node:assert/strict";
import { authFromEnv, PAYGO_SPEECH_ENDPOINT, STEP_PLAN_SPEECH_ENDPOINT } from "../src/auth.ts";
import { MAX_RESPONSE_BYTES, SpeechError, synthesize, synthesizeStream } from "../src/client.ts";
import { audioResponse, deferred } from "./helpers.ts";

test("StepFun request shape, endpoint, headers, and redirect policy match the contract", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl: typeof fetch = async (url, init) => { calls.push({ url: String(url), init }); return audioResponse(); };
  const auth = authFromEnv({ STEPFUN_API_KEY: "private-key" });
  const result = await synthesize({ text: "Hello.", voice: "elegantgentle-female" }, { auth, fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, PAYGO_SPEECH_ENDPOINT);
  assert.equal(calls[0]?.init?.method, "POST");
  assert.equal(calls[0]?.init?.redirect, "error");
  const headers = new Headers(calls[0]?.init?.headers);
  assert.equal(headers.get("authorization"), "Bearer private-key");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("accept"), "audio/mpeg");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    model: "stepaudio-3-tts", input: "Hello.", voice: "elegantgentle-female", response_format: "mp3", markdown_filter: true,
  });
  assert.deepEqual([...result.bytes], [73, 68, 51, 1, 2, 3]);
});

test("Chinese speech requests select the documented zh language", async () => {
  let body: unknown;
  const fetchImpl: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    return audioResponse();
  };
  await synthesize({ text: "你好。", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "private-key" }), fetchImpl });
  assert.deepEqual(body, {
    model: "stepaudio-3-tts", input: "你好。", voice: "v", language: "zh", response_format: "mp3", markdown_filter: true,
  });
});

test("provider endpoint is preserved and env credentials are read per job", async () => {
  const authorizations: string[] = [];
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    urls.push(String(url));
    authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
    return audioResponse();
  };
  await synthesize({ text: "One.", voice: "v" }, { env: { STEPFUN_API_KEY: "first-key" }, fetchImpl });
  await synthesize({ text: "Two.", voice: "v" }, { env: { STEPFUN_API_KEY: "second-key" }, fetchImpl });
  assert.deepEqual(authorizations, ["Bearer first-key", "Bearer second-key"]);
  const providerAuth = authFromEnv({ STEPFUN_API_KEY: "unused" });
  assert(providerAuth);
  await synthesize({ text: "Plan.", voice: "v" }, { auth: { ...providerAuth, endpoint: STEP_PLAN_SPEECH_ENDPOINT }, fetchImpl });
  assert.equal(urls[2], STEP_PLAN_SPEECH_ENDPOINT);
});

test("HTTP statuses map to typed fixed errors without reading error bodies", async () => {
  for (const [status, code] of [[400, "http_error"], [401, "auth_error"], [403, "auth_error"], [429, "rate_limited"], [500, "upstream_error"]] as const) {
    let pulled = false;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulled = true; controller.enqueue(new TextEncoder().encode("PRIVATE-BODY")); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const fetchImpl: typeof fetch = async () => new Response(stream, { status, headers: { "content-type": "application/json" } });
    await assert.rejects(synthesize({ text: "PRIVATE-TEXT", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "PRIVATE-KEY" }), fetchImpl }), (error: unknown) => {
      assert(error instanceof SpeechError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(String(error).includes("PRIVATE"), false);
      return true;
    });
    assert.equal(pulled, false);
    assert.equal(cancelled, true);
  }
});

test("missing auth, timeout, and caller abort are typed", async () => {
  await assert.rejects(synthesize({ text: "x", voice: "v" }, { env: {} }), (error: unknown) => error instanceof SpeechError && error.code === "auth_missing");
  const timeoutFetch: typeof fetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  await assert.rejects(synthesize({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: timeoutFetch, timeoutMs: 5 }), (error: unknown) => error instanceof SpeechError && error.code === "timeout");
  const controller = new AbortController();
  const pending = deferred<Response>();
  const abortFetch: typeof fetch = async () => pending.promise;
  const request = synthesize({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: abortFetch, signal: controller.signal });
  controller.abort();
  pending.reject(new DOMException("aborted", "AbortError"));
  await assert.rejects(request, (error: unknown) => error instanceof SpeechError && error.code === "aborted");
});

test("abort cancels an in-progress response body", async () => {
  const controller = new AbortController();
  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({ start(stream) {
    stream.enqueue(new Uint8Array([1, 2, 3]));
  } }), { headers: { "content-type": "audio/mpeg" } });
  const request = synthesize({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(request, (error: unknown) => error instanceof SpeechError && error.code === "aborted");
});

test("response cap, empty audio, and non-audio bodies are rejected", async () => {
  const auth = authFromEnv({ STEPFUN_API_KEY: "k" });
  const largeFetch: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1));
    controller.close();
  } }), { headers: { "content-type": "audio/mpeg" } });
  await assert.rejects(synthesize({ text: "x", voice: "v" }, { auth, fetchImpl: largeFetch }), (error: unknown) => error instanceof SpeechError && error.code === "response_too_large");
  const emptyFetch: typeof fetch = async () => audioResponse(new Uint8Array());
  await assert.rejects(synthesize({ text: "x", voice: "v" }, { auth, fetchImpl: emptyFetch }), (error: unknown) => error instanceof SpeechError && error.code === "empty_response");
  const textFetch: typeof fetch = async () => new Response("PRIVATE-NON-AUDIO", { headers: { "content-type": "text/plain" } });
  await assert.rejects(synthesize({ text: "PRIVATE-TEXT", voice: "v" }, { auth, fetchImpl: textFetch }), (error: unknown) => error instanceof SpeechError && error.code === "invalid_audio" && !String(error).includes("PRIVATE"));
});

test("streaming request uses PCM SSE and decodes split audio frames", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const pcm = Buffer.from([1, 2, 3, 4]);
  const frame = `data: ${JSON.stringify({ type: "speech.audio.delta", audio: pcm.toString("base64") })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(`${frame}data: {"type":"speech.audio.done"}\n\ndata: [DONE]\n\n`);
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17));
      controller.close();
    },
  });
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const chunks: Uint8Array[] = [];
  for await (const chunk of synthesizeStream({ text: "Hello.", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "private-key" }), fetchImpl })) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), pcm);
  assert.equal(calls[0]?.url, PAYGO_SPEECH_ENDPOINT);
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    model: "stepaudio-3-tts", input: "Hello.", voice: "v", response_format: "pcm", sample_rate: 24000, stream_format: "sse", markdown_filter: true,
  });
});

test("streaming protocol errors are fixed and do not expose upstream text", async () => {
  const fetchImpl: typeof fetch = async () => new Response('data: {"type":"speech.audio.error","message":"PRIVATE"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
  await assert.rejects(async () => {
    for await (const _chunk of synthesizeStream({ text: "PRIVATE", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "PRIVATE-KEY" }), fetchImpl })) void _chunk;
  }, (error: unknown) => error instanceof SpeechError && error.code === "invalid_stream" && !String(error).includes("PRIVATE"));
});
