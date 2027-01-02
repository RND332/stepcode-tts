import type { BranchEntry, BranchMark } from "./types.ts";

export const MAX_SPEECH_CODE_POINTS = 8000;
export const MAX_CHUNK_CODE_POINTS = 1000;
export const MAX_RAW_RETENTION_CODE_POINTS = 32_000;

export interface FinalAssistant {
  readonly entryId: string;
  readonly text: string;
}

export type TextSelection =
  | { readonly kind: "ready"; readonly assistant: FinalAssistant }
  | { readonly kind: "skip"; readonly code: "no_assistant" | "empty_text" | "too_long" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function captureBranch(ctx: { sessionManager: { getBranch(): readonly BranchEntry[] } }): BranchMark {
  const branch = ctx.sessionManager.getBranch();
  return { manager: ctx.sessionManager, entryIds: branch.map((entry) => entry.id).filter((id): id is string => typeof id === "string") };
}

export function branchMatches(mark: BranchMark, ctx: { sessionManager: { getBranch(): readonly BranchEntry[] } }): boolean {
  if (mark.manager !== ctx.sessionManager) return false;
  const branch = ctx.sessionManager.getBranch();
  if (branch.length < mark.entryIds.length) return false;
  return mark.entryIds.every((id, index) => branch[index]?.id === id);
}

function messageText(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "assistant" || message.stopReason !== "stop") return undefined;
  if (!Array.isArray(message.content) || message.content.length === 0) return undefined;
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isRecord(block)) return undefined;
    if (block.type === "text") {
      if (typeof block.text !== "string") return undefined;
      parts.push(block.text);
    } else if (block.type === "toolCall" || block.type === "tool_use" || block.type === "function_call") {
      return undefined;
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function stripFencedCode(text: string): string {
  const output: string[] = [];
  let fence: { readonly character: string; readonly length: number } | undefined;
  for (const line of text.split("\n")) {
    if (!fence) {
      const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (opening) {
        fence = { character: opening[1]![0]!, length: opening[1]!.length };
        output.push("");
      } else {
        output.push(line);
      }
    } else {
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closing && closing[1]![0] === fence.character && closing[1]!.length >= fence.length) fence = undefined;
      output.push("");
    }
  }
  return output.join("\n");
}

export function selectFinalAssistant(mark: BranchMark, ctx: { sessionManager: { getBranch(): readonly BranchEntry[] } }): FinalAssistant | undefined {
  if (!branchMatches(mark, ctx)) return undefined;
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= mark.entryIds.length; index--) {
    const entry = branch[index];
    if (!entry || entry.type !== "message") continue;
    if (typeof entry.id !== "string") return undefined;
    const text = messageText(entry.message);
    return text === undefined ? undefined : { entryId: entry.id, text };
  }
  return undefined;
}

export function prepareSpeechText(input: string): string {
  let text = input.replace(/\r\n?/g, "\n");
  text = text.replace(/<skiptts>[\s\S]*?(?:<\/skiptts>|$)|<\/?skiptts>/g, "");
  text = stripFencedCode(text);
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  text = text.replace(/<((?:https?:\/\/|mailto:)[^>]+)>/g, "");
  text = text.replace(/`+([^`]*?)`+/g, "$1");
  text = text.replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, "$1");
  text = text.replace(/^ {0,3}> ?/gm, "");
  text = text.replace(/^ {0,3}(?:#{1,6}\s+|(?:[-+*]|\d+[.)])\s+)/gm, "");
  text = text.replace(/(\*\*|__|~~|\*)/g, "");
  text = text.replace(/(^|[^\w])_+/g, "$1").replace(/_+(?=[^\w]|$)/g, "");
  text = text.replace(/[()]/g, " ");
  return text.replace(/\s+/g, " ").replace(/\s+([.,!?;:。！？；：])/g, "$1").trim();
}

export function selectionToSpeech(assistant: FinalAssistant | undefined): TextSelection {
  if (!assistant) return { kind: "skip", code: "no_assistant" };
  const text = prepareSpeechText(assistant.text);
  if (!text) return { kind: "skip", code: "empty_text" };
  if (Array.from(text).length > MAX_SPEECH_CODE_POINTS) return { kind: "skip", code: "too_long" };
  return { kind: "ready", assistant: { entryId: assistant.entryId, text } };
}

export function hardCutSpeechText(text: string, limit = MAX_CHUNK_CODE_POINTS): string {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("invalid chunk limit");
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let result = "";
  let whitespaceEnd = 0;
  for (const segment of segmenter.segment(text)) {
    const length = Array.from(prepareSpeechText(result + segment.segment)).length;
    if (length > limit) break;
    result += segment.segment;
    if (/^\s+$/u.test(segment.segment)) whitespaceEnd = result.length;
  }
  if (!result && text) {
    const first = segmenter.segment(text)[Symbol.iterator]().next().value;
    return first?.segment ?? "";
  }
  if (result.length < text.length && whitespaceEnd > 0 && whitespaceEnd < result.length) {
    const boundary = result.slice(0, whitespaceEnd);
    if (prepareSpeechText(boundary)) return boundary;
  }
  return result;
}
