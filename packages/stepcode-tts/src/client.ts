import { authFromEnv, type SpeechAuth } from "./auth.ts";
import { createSseDecoder, type SseEvent } from "./sse.ts";
import type { AudioResult, SpeechRequest } from "./types.ts";

export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 100;
const RETRY_MAX_DELAY_MS = 1_000;

export type SpeechErrorCode =
  | "auth_missing" | "http_error" | "auth_error" | "rate_limited" | "upstream_error"
  | "timeout" | "aborted" | "response_too_large" | "empty_response" | "invalid_audio" | "network_error"
  | "invalid_stream" | "incomplete_stream" | "invalid_audio_chunk";

export class SpeechError extends Error {
  readonly code: SpeechErrorCode;
  readonly status?: number | undefined;
  constructor(code: SpeechErrorCode, status?: number) {
    super("Speech request failed.");
    this.name = "SpeechError";
    this.code = code;
    this.status = status;
  }
}

export interface SynthesizeOptions {
  readonly auth?: SpeechAuth | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number | undefined;
  readonly sleep?: ((delayMs: number) => Promise<void> | void) | undefined;
}

export interface SynthesizeStreamOptions extends SynthesizeOptions {}

function statusError(status: number): SpeechError {
  if (status === 401 || status === 403) return new SpeechError("auth_error", status);
  if (status === 429) return new SpeechError("rate_limited", status);
  if (status >= 500) return new SpeechError("upstream_error", status);
  return new SpeechError("http_error", status);
}

function isAudio(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType.startsWith("audio/") || mediaType === "application/octet-stream";
}

function isRetryable(error: SpeechError): boolean {
  return error.code === "network_error" || error.code === "timeout" || error.code === "rate_limited" || error.code === "upstream_error" || error.code === "incomplete_stream";
}

function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    const delayMs = seconds * 1_000;
    return Number.isFinite(delayMs) ? delayMs : undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

function retryDelayMs(response: Response | undefined, retryIndex: number): number {
  return retryAfterMs(response?.headers.get("retry-after") ?? null) ?? Math.min(RETRY_BASE_DELAY_MS * 2 ** retryIndex, RETRY_MAX_DELAY_MS);
}

function attemptLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ATTEMPTS;
  return Math.max(1, Math.floor(value));
}

function speechFailure(error: unknown, timedOut: boolean, aborted: boolean): SpeechError {
  if (timedOut) return new SpeechError("timeout");
  if (aborted) return new SpeechError("aborted");
  return error instanceof SpeechError ? error : new SpeechError("network_error");
}

async function waitForRetry(delayMs: number, signal: AbortSignal | undefined, sleep: ((delayMs: number) => Promise<void> | void) | undefined): Promise<void> {
  if (signal?.aborted) throw new SpeechError("aborted");
  if (!sleep) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(new SpeechError("aborted")); };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return;
  }
  if (!signal) {
    await sleep(delayMs);
    return;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new SpeechError("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(delayMs), aborted]);
    if (signal.aborted) throw new SpeechError("aborted");
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function languageOption(text: string): { readonly language?: "zh" } {
  return /\p{Script=Han}/u.test(text) ? { language: "zh" } : {};
}

async function readAudio(response: Response, signal: AbortSignal, onAudio: () => void): Promise<Uint8Array> {
  if (!response.body) throw new SpeechError("empty_response");
  if (!isAudio(response.headers.get("content-type") ?? "")) {
    await response.body.cancel().catch(() => undefined);
    throw new SpeechError("invalid_audio");
  }
  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) throw new SpeechError("aborted");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      onAudio();
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new SpeechError("response_too_large");
      chunks.push(value);
    }
    if (signal.aborted) throw new SpeechError("aborted");
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (error instanceof SpeechError) throw error;
    throw new SpeechError(signal.aborted ? "aborted" : "network_error");
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  if (total === 0) throw new SpeechError("empty_response");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function synthesize(request: SpeechRequest, options: SynthesizeOptions = {}): Promise<AudioResult> {
  const auth = options.auth ?? authFromEnv(options.env);
  if (!auth) throw new SpeechError("auth_missing");
  if (options.signal?.aborted) throw new SpeechError("aborted");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxAttempts = attemptLimit(options.maxAttempts);
  const sleep = options.sleep;
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw new SpeechError("aborted");
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const cleanup = () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    };
    let response: Response | undefined;
    let audioStarted = false;
    try {
      const headers = new Headers(auth.headers);
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "audio/mpeg");
      headers.set("Authorization", `Bearer ${auth.apiKey}`);
      response = await fetchImpl(auth.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "stepaudio-3-tts", input: request.text, voice: request.voice, ...languageOption(request.text), response_format: "mp3", markdown_filter: true }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw statusError(response.status);
      }
      const bytes = await readAudio(response, controller.signal, () => { audioStarted = true; });
      if (timedOut) throw new SpeechError("timeout");
      if (controller.signal.aborted) throw new SpeechError("aborted");
      return { bytes, contentType: response.headers.get("content-type") ?? "audio/mpeg" };
    } catch (error) {
      const failure = speechFailure(error, timedOut, controller.signal.aborted);
      cleanup();
      if (!audioStarted && isRetryable(failure) && attempt + 1 < maxAttempts && !options.signal?.aborted) {
        await waitForRetry(retryDelayMs(response, attempt), options.signal, sleep);
        continue;
      }
      throw failure;
    } finally {
      cleanup();
    }
  }
}

export async function* synthesizeStream(request: SpeechRequest, options: SynthesizeStreamOptions = {}): AsyncGenerator<Uint8Array> {
  const auth = options.auth ?? authFromEnv(options.env);
  if (!auth) throw new SpeechError("auth_missing");
  if (options.signal?.aborted) throw new SpeechError("aborted");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxAttempts = attemptLimit(options.maxAttempts);
  const sleep = options.sleep;
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw new SpeechError("aborted");
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let onAbort: (() => void) | undefined;
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      if (reader) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      await response?.body?.cancel().catch(() => undefined);
    };
    let audioStarted = false;
    try {
      const headers = new Headers(auth.headers);
      headers.set("Content-Type", "application/json");
      headers.set("Accept", "text/event-stream");
      headers.set("Authorization", `Bearer ${auth.apiKey}`);
      response = await fetchImpl(auth.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "stepaudio-3-tts", input: request.text, voice: request.voice, ...languageOption(request.text), response_format: "pcm", sample_rate: 24000, stream_format: "sse", markdown_filter: true }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw statusError(response.status);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.split(";", 1)[0]?.trim().toLowerCase() !== "text/event-stream") {
        await response.body?.cancel().catch(() => undefined);
        throw new SpeechError("invalid_stream");
      }
      if (!response.body) throw new SpeechError("empty_response");
      const bodyReader = response.body.getReader();
      reader = bodyReader;
      const decoder = createSseDecoder();
      const textDecoder = new TextDecoder();
      let rawBytes = 0;
      let audioBytes = 0;
      let terminal = false;
      onAbort = () => { void bodyReader.cancel().catch(() => undefined); };
      controller.signal.addEventListener("abort", onAbort, { once: true });
      const consume = function* (events: readonly SseEvent[]): Generator<Uint8Array> {
        for (const event of events) {
          if (event.kind === "audio") {
            audioBytes += event.bytes.byteLength;
            if (audioBytes > MAX_RESPONSE_BYTES) throw new SpeechError("response_too_large");
            audioStarted = true;
            yield event.bytes;
          } else if (event.kind === "done") {
            terminal = true;
            return;
          } else {
            throw new SpeechError(event.code);
          }
        }
      };
      while (!terminal) {
        if (controller.signal.aborted) throw new SpeechError(timedOut ? "timeout" : "aborted");
        const { done, value } = await bodyReader.read();
        if (done) break;
        rawBytes += value.byteLength;
        if (rawBytes > MAX_RESPONSE_BYTES * 2) throw new SpeechError("response_too_large");
        yield* consume(decoder.push(textDecoder.decode(value, { stream: true })));
      }
      if (!terminal) {
        if (timedOut) throw new SpeechError("timeout");
        if (controller.signal.aborted) throw new SpeechError("aborted");
        yield* consume(decoder.push(textDecoder.decode()));
        yield* consume(decoder.end());
      }
      if (!terminal) throw new SpeechError("incomplete_stream");
      if (audioBytes === 0) throw new SpeechError("empty_response");
      if (timedOut) throw new SpeechError("timeout");
      if (controller.signal.aborted) throw new SpeechError("aborted");
      return;
    } catch (error) {
      const failure = speechFailure(error, timedOut, controller.signal.aborted);
      await cleanup();
      if (!audioStarted && isRetryable(failure) && attempt + 1 < maxAttempts && !options.signal?.aborted) {
        await waitForRetry(retryDelayMs(response, attempt), options.signal, sleep);
        continue;
      }
      throw failure;
    } finally {
      await cleanup();
    }
  }
}
