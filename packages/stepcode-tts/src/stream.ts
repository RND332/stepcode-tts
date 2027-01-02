import { hardCutSpeechText, MAX_CHUNK_CODE_POINTS, MAX_RAW_RETENTION_CODE_POINTS, MAX_SPEECH_CODE_POINTS, prepareSpeechText } from "./text.ts";
import type { BranchMark, PhraseDraft } from "./types.ts";

const SKIPTTS_OPEN = "<skiptts>";
const SKIPTTS_CLOSE = "</skiptts>";

export type StreamReconciliation = "matched" | "suffix_appended" | "mismatch" | "no_deltas";

export interface AssistantStream {
  readonly id: number;
  readonly transcript: string;
  readonly rawCodePointLength: number;
  readonly rawPrefix: string;
  readonly rawLimitExceeded: boolean;
  readonly transcriptLimitExceeded: boolean;
  push(event: unknown): readonly PhraseDraft[];
  flush(): readonly PhraseDraft[];
  flushIdle(): readonly PhraseDraft[];
  matchesFinal(message: unknown): boolean;
  finish(finalMessage: unknown): { readonly phrases: readonly PhraseDraft[]; readonly reconciliation: StreamReconciliation };
}

interface Fence {
  readonly character: string;
  readonly length: number;
}

interface TextBlock {
  raw: string;
  pending: string;
  line: string;
  plainLine: boolean;
  fence: Fence | undefined;
  skipInput: string;
  skipping: boolean;
  spaceBefore: boolean;
  emitted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function openingFence(line: string): Fence | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  const marker = match?.[1];
  if (!marker) return undefined;
  return { character: marker.charAt(0), length: marker.length };
}

function isClosingFence(line: string, fence: Fence): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  const marker = match?.[1];
  return marker !== undefined && marker.charAt(0) === fence.character && marker.length >= fence.length;
}

function couldBeFencePrefix(line: string): boolean {
  return /^ {0,3}(?:`{0,2}|~{0,2})$/.test(line);
}

function createBlock(): TextBlock {
  return { raw: "", pending: "", line: "", plainLine: false, fence: undefined, skipInput: "", skipping: false, spaceBefore: false, emitted: false };
}

function partialTagSuffix(text: string, tag: string): number {
  for (let length = Math.min(text.length, tag.length - 1); length > 0; length--) {
    if (text.endsWith(tag.slice(0, length))) return length;
  }
  return 0;
}

function filterSkipTts(block: TextBlock, text: string): string {
  block.skipInput += text;
  const input = block.skipInput;
  let output = "";
  let cursor = 0;
  while (cursor < input.length) {
    if (block.skipping) {
      const close = input.indexOf(SKIPTTS_CLOSE, cursor);
      if (close >= 0) {
        cursor = close + SKIPTTS_CLOSE.length;
        block.skipping = false;
        continue;
      }
      const keep = partialTagSuffix(input.slice(cursor), SKIPTTS_CLOSE);
      block.skipInput = keep > 0 ? input.slice(input.length - keep) : "";
      return output;
    }
    const open = input.indexOf("<", cursor);
    if (open < 0) {
      output += input.slice(cursor);
      block.skipInput = "";
      return output;
    }
    output += input.slice(cursor, open);
    const rest = input.slice(open);
    if (rest.startsWith(SKIPTTS_OPEN)) {
      block.skipping = true;
      cursor = open + SKIPTTS_OPEN.length;
      continue;
    }
    if (rest.startsWith(SKIPTTS_CLOSE)) {
      cursor = open + SKIPTTS_CLOSE.length;
      continue;
    }
    if (SKIPTTS_OPEN.startsWith(rest)) {
      block.skipInput = rest;
      return output;
    }
    output += "<";
    cursor = open + 1;
  }
  block.skipInput = "";
  return output;
}

function filterCode(block: TextBlock, text: string): string {
  block.line += text;
  let output = "";
  let newline = block.line.indexOf("\n");
  while (newline >= 0) {
    const line = block.line.slice(0, newline);
    block.line = block.line.slice(newline + 1);
    if (block.fence) {
      if (isClosingFence(line, block.fence)) block.fence = undefined;
      output += "\n";
    } else if (block.plainLine) {
      output += `${line}\n`;
    } else {
      const fence = openingFence(line);
      if (fence) block.fence = fence;
      output += `${fence ? "" : line}\n`;
    }
    block.plainLine = false;
    newline = block.line.indexOf("\n");
  }

  if (!block.fence) {
    if (block.plainLine) {
      output += block.line;
      block.line = "";
    } else {
      const fence = openingFence(block.line);
      if (fence) {
        block.fence = fence;
        output += "\n";
        block.line = "";
      } else if (!couldBeFencePrefix(block.line)) {
        output += block.line;
        block.line = "";
        block.plainLine = true;
      }
    }
  }
  return output;
}

function lineTail(block: TextBlock): string {
  if (block.fence || !block.line) return "";
  if (!block.plainLine && couldBeFencePrefix(block.line)) return "";
  const tail = block.line;
  block.line = "";
  block.plainLine = true;
  return tail;
}

function normalizedCodePointLength(text: string): number {
  return Array.from(prepareSpeechText(text)).length;
}

function sentenceCut(text: string): number {
  for (let index = 0; index < text.length; index++) {
    const character = text.charAt(index);
    if (/[。！？]/u.test(character)) return index + 1;
    if (/[.!?]/u.test(character) && /\s/u.test(text.charAt(index + 1))) return index + 1;
  }
  return 0;
}

function idleCut(text: string): number {
  let cut = 0;
  for (let index = 0; index < text.length; index++) {
    if (/\s/u.test(text.charAt(index))) cut = index + 1;
  }
  return cut;
}

function finalText(message: unknown): string | undefined {
  const container = isRecord(message) && !Array.isArray(message.content) && isRecord(message.message) ? message.message : message;
  if (!isRecord(container) || !Array.isArray(container.content)) return undefined;
  const parts: string[] = [];
  for (const block of container.content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

export function createAssistantStream(input: { readonly id: number; readonly generation: number; readonly branchMark: BranchMark }): AssistantStream {
  const blocks = new Map<number, TextBlock>();
  let transcript = "";
  let transcriptCodePointLength = 0;
  let transcriptLimitExceeded = false;
  let rawCodePointLength = 0;
  let rawPrefix = "";
  let hasDeltas = false;
  let emittedCount = 0;
  let finished = false;
  let finalResult: { readonly phrases: readonly PhraseDraft[]; readonly reconciliation: StreamReconciliation } | undefined;

  const blockFor = (contentIndex: number): TextBlock => {
    const existing = blocks.get(contentIndex);
    if (existing) return existing;
    const block = createBlock();
    blocks.set(contentIndex, block);
    return block;
  };

  const emit = (block: TextBlock, raw: string, output: PhraseDraft[]): void => {
    const text = prepareSpeechText(raw);
    if (!text) {
      if (/\s/u.test(raw)) block.spaceBefore = true;
      return;
    }
    const separate = transcript.length > 0 && (!block.emitted || block.spaceBefore || /^\s/u.test(raw));
    const addition = `${separate ? " " : ""}${text}`;
    if (transcriptCodePointLength + Array.from(addition).length > MAX_SPEECH_CODE_POINTS) {
      transcriptLimitExceeded = true;
      return;
    }
    const transcriptStart = transcript.length + (separate ? 1 : 0);
    transcript += addition;
    transcriptCodePointLength += Array.from(addition).length;
    output.push({ text, transcriptStart, transcriptEnd: transcriptStart + text.length });
    block.spaceBefore = /\s$/u.test(raw);
    block.emitted = true;
    emittedCount++;
  };

  const drain = (block: TextBlock, output: PhraseDraft[]): void => {
    while (block.pending) {
      const boundary = sentenceCut(block.pending);
      if (boundary > 0 && normalizedCodePointLength(block.pending.slice(0, boundary)) <= MAX_CHUNK_CODE_POINTS) {
        const raw = block.pending.slice(0, boundary);
        block.pending = block.pending.slice(boundary);
        emit(block, raw, output);
        continue;
      }
      if (normalizedCodePointLength(block.pending) > MAX_CHUNK_CODE_POINTS) {
        const cut = hardCutSpeechText(block.pending).length;
        const raw = block.pending.slice(0, cut);
        block.pending = block.pending.slice(cut);
        emit(block, raw, output);
        continue;
      }
      break;
    }
  };

  const feed = (block: TextBlock, text: string, output: PhraseDraft[]): void => {
    let count = 0;
    let retainedCount = 0;
    let retained = "";
    const remaining = Math.max(0, MAX_RAW_RETENTION_CODE_POINTS - rawCodePointLength);
    for (const character of text) {
      count++;
      if (retainedCount < remaining) {
        retained += character;
        retainedCount++;
      }
    }
    rawCodePointLength += count;
    rawPrefix += retained;
    if (retained) block.raw += retained;
    block.pending += filterSkipTts(block, filterCode(block, text));
    drain(block, output);
  };

  const flushBlock = (block: TextBlock, output: PhraseDraft[]): void => {
    block.pending += lineTail(block);
    drain(block, output);
    if (block.pending) emit(block, block.pending, output);
    block.pending = "";
  };

  const flushAll = (output: PhraseDraft[]): void => {
    for (const block of blocks.values()) flushBlock(block, output);
  };

  const flushBlockIdle = (block: TextBlock, output: PhraseDraft[]): void => {
    const cut = idleCut(block.pending);
    if (cut === 0) return;
    const raw = block.pending.slice(0, cut);
    block.pending = block.pending.slice(cut);
    emit(block, raw, output);
  };

  const markBlockBoundary = (): void => {
    for (const block of blocks.values()) if (block.emitted) block.spaceBefore = true;
  };

  const streamedRaw = (): string => Array.from(blocks.values(), (block) => block.raw).join("\n");

  const replaceWith = (text: string, output: PhraseDraft[]): void => {
    blocks.clear();
    rawCodePointLength = 0;
    rawPrefix = "";
    const block = createBlock();
    blocks.set(0, block);
    feed(block, text, output);
    flushAll(output);
  };

  const stream: AssistantStream = {
    id: input.id,
    get transcript() { return transcript; },
    get rawCodePointLength() { return rawCodePointLength; },
    get rawPrefix() { return rawPrefix; },
    get rawLimitExceeded() { return rawCodePointLength > MAX_RAW_RETENTION_CODE_POINTS; },
    get transcriptLimitExceeded() { return transcriptLimitExceeded; },
    push(event) {
      if (finished || !isRecord(event) || !isRecord(event.assistantMessageEvent)) return [];
      if (event.type !== undefined && event.type !== "message_update") return [];
      const update = event.assistantMessageEvent;
      const output: PhraseDraft[] = [];
      if (update.type === "text_delta") {
        if (typeof update.contentIndex !== "number" || !Number.isInteger(update.contentIndex) || update.contentIndex < 0 || typeof update.delta !== "string") return [];
        hasDeltas = true;
        feed(blockFor(update.contentIndex), update.delta, output);
      } else if (update.type === "text_start") {
        if (typeof update.contentIndex === "number" && Number.isInteger(update.contentIndex) && update.contentIndex >= 0) blockFor(update.contentIndex);
      } else if (update.type === "text_end") {
        flushAll(output);
        markBlockBoundary();
      } else if (update.type === "toolcall_start") {
        flushAll(output);
        markBlockBoundary();
      }
      return output;
    },
    flush() {
      if (finished) return [];
      const output: PhraseDraft[] = [];
      flushAll(output);
      return output;
    },
    flushIdle() {
      if (finished) return [];
      const output: PhraseDraft[] = [];
      for (const block of blocks.values()) flushBlockIdle(block, output);
      return output;
    },
    matchesFinal(message) {
      const authoritative = finalText(message);
      if (authoritative === undefined) return false;
      const normalized = prepareSpeechText(authoritative);
      if (!normalized || !transcript) return false;
      return normalized === transcript || normalized.startsWith(transcript) || transcript.startsWith(normalized);
    },
    finish(finalMessage) {
      if (finalResult) return finalResult;
      finished = true;
      const output: PhraseDraft[] = [];
      const authoritative = finalText(finalMessage);
      if (!hasDeltas) {
        if (authoritative !== undefined) replaceWith(authoritative, output);
        finalResult = { phrases: output, reconciliation: "no_deltas" };
        return finalResult;
      }

      const streamed = streamedRaw();
      if (!stream.rawLimitExceeded && authoritative === streamed) {
        flushAll(output);
        finalResult = { phrases: output, reconciliation: "matched" };
      } else if (!stream.rawLimitExceeded && authoritative?.startsWith(streamed)) {
        const suffix = authoritative.slice(streamed.length);
        const lastBlock = Array.from(blocks.values()).at(-1) ?? blockFor(0);
        feed(lastBlock, suffix, output);
        flushAll(output);
        finalResult = { phrases: output, reconciliation: "suffix_appended" };
      } else if (emittedCount === 0 && authoritative !== undefined) {
        replaceWith(authoritative, output);
        finalResult = { phrases: output, reconciliation: "mismatch" };
      } else {
        flushAll(output);
        finalResult = { phrases: output, reconciliation: "mismatch" };
      }
      return finalResult;
    },
  };
  return stream;
}
