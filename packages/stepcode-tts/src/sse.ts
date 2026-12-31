import { Buffer } from "node:buffer";

type PcmFormat = typeof import("./types.ts").PCM_FORMAT;
const PCM_BYTES_PER_SAMPLE: PcmFormat["bytesPerSample"] = 2;

export type SseEvent =
  | { readonly kind: "audio"; readonly bytes: Uint8Array }
  | { readonly kind: "done" }
  | { readonly kind: "error"; readonly code: "invalid_stream" | "invalid_audio_chunk" | "incomplete_stream" };

export interface SseDecoder {
  push(text: string): readonly SseEvent[];
  end(): readonly SseEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function decodeAudio(value: unknown): SseEvent | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length % 4 !== 0) return { kind: "error", code: "invalid_audio_chunk" };
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return { kind: "error", code: "invalid_audio_chunk" };
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) return { kind: "error", code: "invalid_audio_chunk" };
  if (bytes.length % PCM_BYTES_PER_SAMPLE !== 0) return { kind: "error", code: "invalid_audio_chunk" };
  return { kind: "audio", bytes: Uint8Array.from(bytes) };
}

function dispatch(data: string, eventType: string | undefined): SseEvent | undefined {
  if (data.trim() === "[DONE]") return { kind: "done" };
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return { kind: "error", code: "invalid_stream" };
  }
  if (!isRecord(payload)) return { kind: "error", code: "invalid_stream" };
  if (payload.type !== undefined && typeof payload.type !== "string") return { kind: "error", code: "invalid_stream" };
  const type = typeof payload.type === "string" ? payload.type : eventType;
  if (type === undefined) return { kind: "error", code: "invalid_stream" };
  if (type === "speech.audio.done") return { kind: "done" };
  if (type === "speech.audio.error") return { kind: "error", code: "invalid_stream" };
  if (type === "speech.audio.delta") return decodeAudio(payload.delta ?? payload.audio);
  return undefined;
}

interface Line {
  readonly text: string;
  readonly rest: string;
}

function takeLine(buffer: string): Line | undefined {
  for (let index = 0; index < buffer.length; index++) {
    const character = buffer.charAt(index);
    if (character === "\n") return { text: buffer.slice(0, index), rest: buffer.slice(index + 1) };
    if (character === "\r") {
      if (index + 1 === buffer.length) return undefined;
      const width = buffer.charAt(index + 1) === "\n" ? 2 : 1;
      return { text: buffer.slice(0, index), rest: buffer.slice(index + width) };
    }
  }
  return undefined;
}

export function createSseDecoder(): SseDecoder {
  let buffer = "";
  let data = "";
  let hasData = false;
  let eventType: string | undefined;
  let terminal = false;

  const consumeLine = (line: string): SseEvent | undefined => {
    if (line === "") {
      const event = hasData ? dispatch(data.slice(0, -1), eventType) : undefined;
      data = "";
      hasData = false;
      eventType = undefined;
      return event;
    }
    if (line.startsWith(":")) return undefined;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      data += `${value}\n`;
      hasData = true;
    } else if (field === "event") {
      eventType = value;
    }
    return undefined;
  };

  return {
    push(text) {
      if (terminal) return [];
      buffer += text;
      const output: SseEvent[] = [];
      let line = takeLine(buffer);
      while (line) {
        buffer = line.rest;
        const event = consumeLine(line.text);
        if (event) {
          output.push(event);
          if (event.kind !== "audio") {
            terminal = true;
            buffer = "";
            data = "";
            hasData = false;
            eventType = undefined;
            break;
          }
        }
        line = takeLine(buffer);
      }
      return output;
    },
    end() {
      if (terminal) return [];
      terminal = true;
      buffer = "";
      data = "";
      hasData = false;
      eventType = undefined;
      return [{ kind: "error", code: "incomplete_stream" }];
    },
  };
}
