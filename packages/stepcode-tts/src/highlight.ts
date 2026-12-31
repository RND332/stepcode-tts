import type { WordSpan } from "./types.ts";

const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function wordSpans(text: string): readonly WordSpan[] {
  const spans: WordSpan[] = [];
  for (const segment of WORD_SEGMENTER.segment(text)) {
    if (segment.isWordLike === true) spans.push({ start: segment.index, end: segment.index + segment.segment.length });
  }
  return spans;
}

export function advanceSpokenEnd(text: string, currentEnd: number, targetEnd: number): number {
  if (!Number.isFinite(targetEnd) || targetEnd <= currentEnd) return currentEnd;
  const target = Math.max(0, Math.min(text.length, targetEnd));
  const spans = wordSpans(text);
  for (const span of spans) {
    if (span.end >= target) return Math.max(currentEnd, span.end);
  }
  const last = spans.at(-1);
  return last ? Math.max(currentEnd, last.end) : Math.max(currentEnd, target);
}

export function estimatePhraseDurationMs(text: string): number {
  let graphemes = 0;
  let pauseMs = 0;
  for (const segment of GRAPHEME_SEGMENTER.segment(text)) {
    graphemes++;
    if (/^[.!?。！？]$/u.test(segment.segment)) pauseMs += 180;
    else if (/^[,;:，；：]$/u.test(segment.segment)) pauseMs += 80;
  }
  return Math.max(250, Math.round(graphemes * 55 + pauseMs));
}

export function progressOffset(start: number, end: number, playedMs: number, durationMs: number): number {
  if (!Number.isFinite(playedMs) || playedMs <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) return start;
  if (playedMs >= durationMs) return end;
  const ratio = playedMs / durationMs;
  return Math.round(start + (end - start) * ratio);
}
