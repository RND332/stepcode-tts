import type { WordSpan } from "./types.ts";

const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface TimingSegment {
  readonly end: number;
  readonly cumulative: number;
}

export interface PhraseTiming {
  readonly estimatedDurationMs: number;
  offsetAt(playedMs: number, durationMs: number, allowEnd?: boolean): number;
}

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

function pauseMs(grapheme: string): number {
  if (/^[.!?。！？]$/u.test(grapheme)) return 180;
  if (/^[,;:，；：]$/u.test(grapheme)) return 80;
  return 0;
}

function graphemeMs(grapheme: string): number {
  if (/\p{Script=Han}/u.test(grapheme)) return 200;
  if (/^[A-Za-z0-9]$/u.test(grapheme)) return 60;
  return 55;
}

export function createPhraseTiming(text: string): PhraseTiming {
  const segments: TimingSegment[] = [];
  let total = 0;
  for (const segment of GRAPHEME_SEGMENTER.segment(text)) {
    total += graphemeMs(segment.segment) + pauseMs(segment.segment);
    segments.push({ end: segment.index + segment.segment.length, cumulative: total });
  }
  const finalOffset = segments.at(-1)?.end ?? 0;
  const previousFinalOffset = segments.at(-2)?.end ?? 0;
  return {
    estimatedDurationMs: Math.max(250, Math.round(total)),
    offsetAt(playedMs, durationMs, allowEnd = true) {
      if (!Number.isFinite(playedMs) || playedMs <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
      if (playedMs >= durationMs || total === 0) return allowEnd ? finalOffset : previousFinalOffset;
      const target = total * (playedMs / durationMs);
      for (const segment of segments) {
        if (segment.cumulative + 1e-9 < target) continue;
        return !allowEnd && segment.end === finalOffset ? previousFinalOffset : segment.end;
      }
      return allowEnd ? finalOffset : previousFinalOffset;
    },
  };
}

export function estimatePhraseDurationMs(text: string): number {
  return createPhraseTiming(text).estimatedDurationMs;
}

export function progressOffset(start: number, end: number, playedMs: number, durationMs: number): number {
  if (!Number.isFinite(playedMs) || playedMs <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) return start;
  if (playedMs >= durationMs) return end;
  const ratio = playedMs / durationMs;
  return Math.round(start + (end - start) * ratio);
}
