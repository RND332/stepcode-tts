import { MAX_CHUNK_CODE_POINTS, prepareSpeechText } from "./text.ts";
import type { BranchMark, PhraseDraft } from "./types.ts";

export type StreamReconciliation = "matched" | "suffix_appended" | "mismatch" | "no_deltas";

export interface AssistantStream {
  readonly id: number;
  readonly transcript: string;
  push(event: unknown): readonly PhraseDraft[];
  flush(): readonly PhraseDraft[];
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
  return { raw: "", pending: "", line: "", plainLine: false, fence: undefined };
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
    if (/[.!?。！？]/u.test(text.charAt(index)) && /\s/u.test(text.charAt(index + 1))) return index + 1;
  }
  return 0;
}

function hardCut(text: string): number {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let cut = 0;
  let end = 0;
  let first = 0;
  for (const segment of segmenter.segment(text)) {
    if (end === 0) first = segment.segment.length;
    end += segment.segment.length;
    if (normalizedCodePointLength(text.slice(0, end)) <= MAX_CHUNK_CODE_POINTS) cut = end;
    else break;
  }
  return cut || first;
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

  const emit = (raw: string, output: PhraseDraft[]): void => {
    const text = prepareSpeechText(raw);
    if (!text) return;
    const transcriptStart = transcript.length + (transcript ? 1 : 0);
    transcript += `${transcript ? " " : ""}${text}`;
    output.push({ text, transcriptStart, transcriptEnd: transcriptStart + text.length });
    emittedCount++;
  };

  const drain = (block: TextBlock, output: PhraseDraft[]): void => {
    while (block.pending) {
      const boundary = sentenceCut(block.pending);
      if (boundary > 0 && normalizedCodePointLength(block.pending.slice(0, boundary)) <= MAX_CHUNK_CODE_POINTS) {
        const raw = block.pending.slice(0, boundary);
        block.pending = block.pending.slice(boundary);
        emit(raw, output);
        continue;
      }
      if (normalizedCodePointLength(block.pending) > MAX_CHUNK_CODE_POINTS) {
        const cut = hardCut(block.pending);
        const raw = block.pending.slice(0, cut);
        block.pending = block.pending.slice(cut);
        emit(raw, output);
        continue;
      }
      break;
    }
  };

  const feed = (block: TextBlock, text: string, output: PhraseDraft[]): void => {
    block.raw += text;
    block.pending += filterCode(block, text);
    drain(block, output);
  };

  const flushBlock = (block: TextBlock, output: PhraseDraft[]): void => {
    block.pending += lineTail(block);
    drain(block, output);
    if (block.pending) emit(block.pending, output);
    block.pending = "";
  };

  const flushAll = (output: PhraseDraft[]): void => {
    for (const block of blocks.values()) flushBlock(block, output);
  };

  const streamedRaw = (): string => Array.from(blocks.values(), (block) => block.raw).join("\n");

  const replaceWith = (text: string, output: PhraseDraft[]): void => {
    blocks.clear();
    const block = createBlock();
    blocks.set(0, block);
    feed(block, text, output);
    flushAll(output);
  };

  const stream: AssistantStream = {
    id: input.id,
    get transcript() { return transcript; },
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
      } else if (update.type === "toolcall_start") {
        flushAll(output);
      }
      return output;
    },
    flush() {
      if (finished) return [];
      const output: PhraseDraft[] = [];
      flushAll(output);
      return output;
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
      if (authoritative === streamed) {
        flushAll(output);
        finalResult = { phrases: output, reconciliation: "matched" };
      } else if (authoritative?.startsWith(streamed)) {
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
