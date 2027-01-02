import test from "node:test";
import assert from "node:assert/strict";
import { authFromEnv, PAYGO_SPEECH_ENDPOINT, STEP_PLAN_SPEECH_ENDPOINT } from "../src/auth.ts";
import { MAX_RESPONSE_BYTES, SpeechError, synthesize, synthesizeStream } from "../src/client.ts";
import { audioResponse, deferred } from "./helpers.ts";

const noSleep = async (): Promise<void> => {};

function sseResponse(bytes = new Uint8Array([1, 2])): Response {
  const frame = `data: ${JSON.stringify({ type: "speech.audio.delta", audio: Buffer.from(bytes).toString("base64") })}\n\n`;
  return new Response(`${frame}data: {"type":"speech.audio.done"}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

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
    const fetchImpl: typeof fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { pulled = true; controller.enqueue(new TextEncoder().encode("PRIVATE-BODY")); },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 });
      return new Response(stream, { status, headers: { "content-type": "application/json" } });
    };
    await assert.rejects(synthesize({ text: "PRIVATE-TEXT", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "PRIVATE-KEY" }), fetchImpl, sleep: noSleep }), (error: unknown) => {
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
  await assert.rejects(synthesize({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: timeoutFetch, timeoutMs: 5, sleep: noSleep }), (error: unknown) => error instanceof SpeechError && error.code === "timeout");
  const controller = new AbortController();
  const pending = deferred<Response>();
  let abortCalls = 0;
  const abortFetch: typeof fetch = async () => { abortCalls++; return pending.promise; };
  const request = synthesize({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: abortFetch, signal: controller.signal });
  controller.abort();
  pending.reject(new DOMException("aborted", "AbortError"));
  await assert.rejects(request, (error: unknown) => error instanceof SpeechError && error.code === "aborted");
  assert.equal(abortCalls, 1);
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

test("streaming terminal cancels the reader and body without failing success", async () => {
  for (const terminal of ['data: {"type":"speech.audio.done"}\n\n', "data: [DONE]\n\n"]) {
    let cancelled = 0;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        const audio = 'data: {"type":"speech.audio.delta","audio":"AQI="}\n\n';
        controller.enqueue(new TextEncoder().encode(audio + terminal));
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    const fetchImpl: typeof fetch = async () => new Response(stream, { headers: { "content-type": "text/event-stream" } });
    const chunks: Uint8Array[] = [];
    for await (const chunk of synthesizeStream({ text: "x", voice: "v" }, { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl })) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2]));
    assert.equal(pulled, 1);
    assert.equal(cancelled, 1);
  }
});

test("network and timeout failures retry before audio with exponential backoff", async () => {
  for (const failure of ["network", "timeout"] as const) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      if (calls > 1) return audioResponse();
      if (failure === "network") throw new TypeError("PRIVATE-NETWORK");
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("PRIVATE-TIMEOUT", "AbortError")), { once: true });
      });
    };
    const result = await synthesize({ text: "Hello.", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "private-key" }), fetchImpl, timeoutMs: 5, maxAttempts: 3,
      sleep: async (delayMs) => { delays.push(delayMs); },
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [100]);
    assert.deepEqual([...result.bytes], [73, 68, 51, 1, 2, 3]);
  }
});

test("HTTP 429 and 5xx retries honor Retry-After and preserve the request", async () => {
  for (const [status, retryAfter, expectedDelay] of [[429, "2", 2000], [500, "0", 0], [503, "invalid", 100]] as const) {
    let calls = 0;
    const delays: number[] = [];
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      bodies.push(String(init?.body));
      if (calls === 1) return new Response("PRIVATE-UPSTREAM", { status, headers: { "retry-after": retryAfter } });
      return audioResponse();
    };
    await synthesize({ text: "Hello.", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "private-key" }), fetchImpl,
      sleep: async (delayMs) => { delays.push(delayMs); },
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [expectedDelay]);
    assert.equal(bodies[0], bodies[1]);
  }
});

test("Retry-After HTTP dates are converted to delays", async (t) => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const delays: number[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls++;
    if (calls === 1) return new Response("PRIVATE", { status: 429, headers: { "retry-after": new Date(now + 3_000).toUTCString() } });
    return audioResponse();
  };
  await synthesize({ text: "x", voice: "v" }, {
    auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl,
    sleep: async (delayMs) => { delays.push(delayMs); },
  });
  assert.equal(calls, 2);
  assert.deepEqual(delays, [3000]);
});

test("retry defaults are bounded and exponential backoff is capped", async () => {
  for (const [maxAttempts, expectedCalls, expectedDelays] of [
    [undefined, 3, [100, 200]],
    [6, 6, [100, 200, 400, 800, 1000]],
  ] as const) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async () => { calls++; throw new TypeError("PRIVATE-NETWORK"); };
    await assert.rejects(synthesize({ text: "x", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, maxAttempts,
      sleep: async (delayMs) => { delays.push(delayMs); },
    }), (error: unknown) => error instanceof SpeechError && error.code === "network_error" && !String(error).includes("PRIVATE"));
    assert.equal(calls, expectedCalls);
    assert.deepEqual(delays, expectedDelays);
  }
});

test("auth and other fixed HTTP failures never retry", async () => {
  for (const [status, code] of [[400, "http_error"], [401, "auth_error"], [403, "auth_error"], [404, "http_error"], [422, "http_error"]] as const) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async () => { calls++; return new Response("PRIVATE", { status }); };
    await assert.rejects(synthesize({ text: "x", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl,
      sleep: async (delayMs) => { delays.push(delayMs); },
    }), (error: unknown) => error instanceof SpeechError && error.code === code && error.status === status);
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  }
});

test("caller abort during retry backoff prevents another request", async () => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls++; return new Response("PRIVATE", { status: 503 }); };
  await assert.rejects(synthesize({ text: "x", voice: "v" }, {
    auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, signal: controller.signal,
    sleep: async () => { controller.abort(); },
  }), (error: unknown) => error instanceof SpeechError && error.code === "aborted");
  assert.equal(calls, 1);
});

test("streaming retries transient failures before the first audio frame", async () => {
  for (const failure of ["network", "timeout", "eof", 429, 503] as const) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      if (calls > 1) return sseResponse();
      if (failure === "network") {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new TypeError("PRIVATE-NETWORK")); } }), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (failure === "timeout") {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("PRIVATE-TIMEOUT", "AbortError")), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      if (failure === "eof") return new Response("", { headers: { "content-type": "text/event-stream" } });
      return new Response("PRIVATE-UPSTREAM", { status: failure, headers: { "retry-after": "1" } });
    };
    const chunks: Uint8Array[] = [];
    for await (const chunk of synthesizeStream({ text: "x", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, timeoutMs: 5,
      sleep: async (delayMs) => { delays.push(delayMs); },
    })) chunks.push(chunk);
    assert.equal(calls, 2);
    assert.deepEqual(delays, [failure === 429 || failure === 503 ? 1000 : 100]);
    assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2]));
  }
});

test("audio body failures retry only before the first byte", async () => {
  for (const failure of ["network", "timeout"] as const) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls++;
      if (calls > 1) return audioResponse();
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        if (failure === "network") controller.error(new TypeError("PRIVATE-NETWORK"));
        else init?.signal?.addEventListener("abort", () => controller.error(new DOMException("PRIVATE-TIMEOUT", "AbortError")), { once: true });
      } }), { headers: { "content-type": "audio/mpeg" } });
    };
    await synthesize({ text: "x", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, timeoutMs: 5,
      sleep: async (delayMs) => { delays.push(delayMs); },
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [100]);
  }
});

test("failures after audio starts never retry", async () => {
  let audioCalls = 0;
  const audioFetch: typeof fetch = async () => {
    audioCalls++;
    let pulls = 0;
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      pulls++;
      if (pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]));
      else controller.error(new TypeError("PRIVATE-AFTER-AUDIO"));
    } }, { highWaterMark: 0 }), { headers: { "content-type": "audio/mpeg" } });
  };
  await assert.rejects(synthesize({ text: "x", voice: "v" }, {
    auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: audioFetch, sleep: noSleep,
  }), (error: unknown) => error instanceof SpeechError && error.code === "network_error");
  assert.equal(audioCalls, 1);

  let streamCalls = 0;
  const streamFetch: typeof fetch = async () => {
    streamCalls++;
    let pulls = 0;
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      pulls++;
      if (pulls === 1) {
        const frame = 'data: {"type":"speech.audio.delta","audio":"AQI="}\n\n';
        controller.enqueue(new TextEncoder().encode(frame));
      } else {
        controller.error(new TypeError("PRIVATE-AFTER-AUDIO"));
      }
    } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  };
  const chunks: Uint8Array[] = [];
  await assert.rejects(async () => {
    for await (const chunk of synthesizeStream({ text: "x", voice: "v" }, {
      auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl: streamFetch, sleep: noSleep,
    })) chunks.push(chunk);
  }, (error: unknown) => error instanceof SpeechError && error.code === "network_error");
  assert.equal(streamCalls, 1);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([1, 2]));
});

test("invalid audio and streams never retry", async () => {
  const cases: { readonly response: () => Response; readonly stream: boolean; readonly code: SpeechError["code"] }[] = [
    { response: () => new Response("PRIVATE", { headers: { "content-type": "text/plain" } }), stream: false, code: "invalid_audio" },
    { response: () => audioResponse(new Uint8Array()), stream: false, code: "empty_response" },
    { response: () => new Response("PRIVATE", { headers: { "content-type": "text/plain" } }), stream: true, code: "invalid_stream" },
    { response: () => new Response('data: {"type":"speech.audio.error","message":"PRIVATE"}\n\n', { headers: { "content-type": "text/event-stream" } }), stream: true, code: "invalid_stream" },
  ];
  for (const entry of cases) {
    let calls = 0;
    const delays: number[] = [];
    const fetchImpl: typeof fetch = async () => { calls++; return entry.response(); };
    const options = { auth: authFromEnv({ STEPFUN_API_KEY: "k" }), fetchImpl, sleep: async (delayMs: number) => { delays.push(delayMs); } };
    const run = entry.stream
      ? async () => { for await (const _chunk of synthesizeStream({ text: "x", voice: "v" }, options)) void _chunk; }
      : () => synthesize({ text: "x", voice: "v" }, options);
    await assert.rejects(run, (error: unknown) => error instanceof SpeechError && error.code === entry.code);
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  }
});
