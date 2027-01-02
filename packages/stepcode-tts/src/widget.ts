import { wordSpans } from "./highlight.ts";
import { prepareSpeechText } from "./text.ts";
import type { TranscriptView } from "./types.ts";

interface MarkdownTransformerContext {
  readonly messageType: "user" | "assistant" | "assistant-thinking";
  readonly isStreaming: boolean;
  readonly availableWidth: number;
}

interface WidgetComponent {
  render(width: number): string[];
  invalidate(): void;
}

interface WidgetFactory {
  (tui: { readonly requestRender: (force?: boolean) => void }, theme: unknown): WidgetComponent;
}

interface WidgetUi {
  setWidget(id: string, factory: WidgetFactory, options: { readonly placement: "aboveEditor" }): void;
}

export interface SpeechHighlighter {
  attach(ui: WidgetUi): void;
  update(view: TranscriptView): void;
  clear(): void;
  transform(markdown: string, context: MarkdownTransformerContext): string;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

interface OpenRange {
  start: number;
  end: number;
}

export const SPEECH_MARKER = "\uE000";
const CODE_BOUNDARY = "\u200b";
const HISTORY_LIMIT = 32;

function lineRanges(text: string): Array<{ readonly start: number; readonly end: number; readonly line: string }> {
  const ranges: Array<{ start: number; end: number; line: string }> = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline + 1;
    ranges.push({ start, end, line: text.slice(start, end).replace(/\r?\n$/u, "") });
    start = end;
  }
  return ranges;
}

function fencedCodeRanges(text: string): OpenRange[] {
  const ranges: OpenRange[] = [];
  let fence: { readonly character: string; readonly length: number; readonly range: OpenRange } | undefined;
  for (const entry of lineRanges(text)) {
    if (!fence) {
      const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(entry.line);
      const marker = opening?.[1];
      if (!marker) continue;
      const range = { start: entry.start, end: entry.end };
      ranges.push(range);
      fence = { character: marker.charAt(0), length: marker.length, range };
      continue;
    }
    fence.range.end = entry.end;
    const closing = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(entry.line);
    const marker = closing?.[1];
    if (marker && marker.charAt(0) === fence.character && marker.length >= fence.length) fence = undefined;
  }
  return ranges;
}

function excludedRanges(text: string): readonly Range[] {
  const ranges: Range[] = fencedCodeRanges(text);
  for (const match of text.matchAll(/<skiptts>[\s\S]*?(?:<\/skiptts>|$)|<\/?skiptts>/gu)) {
    ranges.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  for (const match of text.matchAll(/!?\[[^\]]*\]\([^)]*\)/gu)) {
    const open = match[0].indexOf("(");
    if (open >= 0) ranges.push({ start: (match.index ?? 0) + open, end: (match.index ?? 0) + match[0].length });
  }
  for (const match of text.matchAll(/!?\[[^\]]*\]\[[^\]]*\]/gu)) {
    const second = match[0].lastIndexOf("[");
    if (second >= 0) ranges.push({ start: (match.index ?? 0) + second, end: (match.index ?? 0) + match[0].length });
  }
  for (const match of text.matchAll(/<(?:https?:\/\/|mailto:)[^>]+>/gu)) {
    ranges.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return ranges;
}

function inlineCodeRanges(text: string): readonly Range[] {
  const ranges: Range[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text.charAt(cursor) !== "`") {
      cursor++;
      continue;
    }
    let openEnd = cursor;
    while (text.charAt(openEnd) === "`") openEnd++;
    const length = openEnd - cursor;
    let search = openEnd;
    let closeStart = -1;
    while (search < text.length) {
      if (text.charAt(search) !== "`") {
        search++;
        continue;
      }
      let closeEnd = search;
      while (text.charAt(closeEnd) === "`") closeEnd++;
      if (closeEnd - search === length) {
        closeStart = search;
        break;
      }
      search = closeEnd;
    }
    if (closeStart < 0) {
      cursor = openEnd;
      continue;
    }
    ranges.push({ start: cursor, end: closeStart + length });
    cursor = closeStart + length;
  }
  return ranges;
}

function inside(position: number, ranges: readonly Range[]): boolean {
  return ranges.some((range) => position >= range.start && position < range.end);
}

function localSpokenEnd(markdown: string, view: TranscriptView | undefined): number {
  const normalized = prepareSpeechText(markdown);
  if (!view || !normalized || view.spokenEnd <= 0) return 0;
  const exact = view.text.lastIndexOf(normalized);
  if (exact >= 0) return Math.max(0, Math.min(normalized.length, view.spokenEnd - exact));
  const anchor = normalized.slice(0, Math.min(32, normalized.length));
  const partial = view.text.lastIndexOf(anchor);
  if (partial >= 0) return Math.max(0, Math.min(normalized.length, view.spokenEnd - partial));
  if (normalized.startsWith(view.text)) return Math.max(0, Math.min(normalized.length, view.spokenEnd));
  if (view.text.startsWith(normalized)) return normalized.length;
  return 0;
}

function codeFence(word: string): string {
  let longest = 0;
  for (const match of word.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  return "`".repeat(longest + 1);
}

function matchSpecificity(normalized: string, view: TranscriptView): 0 | 1 | 2 | undefined {
  if (!view.text) return undefined;
  if (view.text === normalized) return 0;
  if (normalized.startsWith(view.text)) return 1;
  if (view.text.includes(normalized)) return 2;
  return undefined;
}

function hasIdentity(view: TranscriptView): boolean {
  return view.streamId !== undefined || Boolean(view.entryId || view.messageId);
}

function sameIdentity(left: TranscriptView, right: TranscriptView): boolean {
  if (left.streamId !== undefined || right.streamId !== undefined) {
    return left.streamId !== undefined && left.streamId === right.streamId;
  }
  if (left.entryId && right.entryId) return left.entryId === right.entryId;
  if (left.entryId || right.entryId) {
    return Boolean(left.messageId && right.messageId && left.messageId === right.messageId && left.text === right.text);
  }
  return Boolean(left.messageId && right.messageId && left.messageId === right.messageId);
}

export function highlightMarkdown(markdown: string, view: TranscriptView | undefined): string {
  const spokenEnd = localSpokenEnd(markdown, view);
  if (spokenEnd <= 0) return markdown;
  const normalized = prepareSpeechText(markdown);
  const words = wordSpans(normalized);
  let complete = 0;
  let partialLength = 0;
  for (const span of words) {
    if (span.end <= spokenEnd) complete++;
    else {
      if (spokenEnd > span.start) partialLength = spokenEnd - span.start;
      break;
    }
  }
  if (complete === 0 && partialLength === 0) return markdown;

  const excluded = excludedRanges(markdown);
  const inlineCode = inlineCodeRanges(markdown);
  const candidates = wordSpans(markdown).filter((span) => !inside(span.start, excluded));
  let cursor = 0;
  let output = "";
  let wrapped = 0;
  let wordIndex = 0;
  let candidateIndex = 0;
  let previousGenerated = false;
  while (candidateIndex < candidates.length) {
    const span = candidates[candidateIndex]!;
    if (wordIndex > complete || (wordIndex === complete && partialLength === 0)) break;
    const inline = inside(span.start, inlineCode);
    const group = [span];
    if (!inline) {
      while (candidates[candidateIndex + group.length]?.start === group.at(-1)?.end
        && !inside(candidates[candidateIndex + group.length]!.start, inlineCode)) {
        group.push(candidates[candidateIndex + group.length]!);
      }
    }
    let colored = "";
    let remainingPartial = partialLength;
    let consumed = 0;
    for (const member of group) {
      const word = markdown.slice(member.start, member.end);
      const coloredLength = wordIndex + consumed < complete ? word.length : Math.min(word.length, remainingPartial);
      colored += word.slice(0, coloredLength);
      remainingPartial -= coloredLength;
      consumed++;
      if (coloredLength < word.length) break;
    }
    if (!colored) break;
    const raw = markdown.slice(span.start, group.at(-1)!.end);
    const gap = markdown.slice(cursor, span.start);
    if (previousGenerated && gap.startsWith("`")) output += CODE_BOUNDARY;
    output += gap;
    if (inline) {
      output += wordIndex < complete ? `${SPEECH_MARKER}${raw}` : raw;
    } else {
      if (gap.endsWith("`")) output += CODE_BOUNDARY;
      const fence = codeFence(colored);
      output += `${fence}${SPEECH_MARKER}${colored}${fence}${raw.slice(colored.length)}`;
    }
    cursor = group.at(-1)!.end;
    previousGenerated = !inline;
    wrapped++;
    wordIndex += consumed;
    candidateIndex += group.length;
  }
  if (wrapped === 0) return markdown;
  return output + markdown.slice(cursor);
}

export function createSpeechHighlighter(): SpeechHighlighter {
  let attachedUi: WidgetUi | undefined;
  let history: TranscriptView[] = [];
  let requestRender: ((force?: boolean) => void) | undefined;

  return {
    attach(ui) {
      if (attachedUi === ui) return;
      attachedUi = ui;
      ui.setWidget("tts", (tui) => {
        requestRender = (force) => tui.requestRender(force);
        return { render: () => [], invalidate: () => {} };
      }, { placement: "aboveEditor" });
    },
    update(nextView) {
      const identified = hasIdentity(nextView);
      const existing = history.findIndex((entry) => identified
        ? sameIdentity(entry, nextView)
        : !hasIdentity(entry) && entry.text === nextView.text);
      if (existing >= 0) history.splice(existing, 1);
      history.push(nextView);
      if (history.length > HISTORY_LIMIT) history.shift();
      requestRender?.(true);
    },
    clear() {
      history = [];
      requestRender?.();
    },
    transform(markdown, context) {
      const normalized = prepareSpeechText(markdown);
      let matched: TranscriptView | undefined;
      if (normalized) {
        const matches: TranscriptView[] = [];
        let bestSpecificity: 0 | 1 | 2 | undefined;
        for (let index = history.length - 1; index >= 0; index--) {
          const entry = history[index]!;
          const specificity = matchSpecificity(normalized, entry);
          if (specificity === undefined) continue;
          if (bestSpecificity === undefined || specificity < bestSpecificity) {
            bestSpecificity = specificity;
            matches.length = 0;
          }
          if (specificity === bestSpecificity) matches.push(entry);
        }
        if (matches.length === 1) {
          matched = matches[0];
        } else if (matches.length > 1 && context.isStreaming) {
          matched = matches[0];
        } else if (matches.length > 1 && matches.every((entry) => entry.text === matches[0]!.text && entry.spokenEnd === matches[0]!.spokenEnd)) {
          matched = matches[0];
        }
      }
      return highlightMarkdown(markdown, matched).replace(/<\/?skiptts>/g, "");
    },
  };
}
