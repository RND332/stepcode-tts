import { wordSpans } from "./highlight.ts";
import type { TranscriptView } from "./types.ts";

interface WidgetTheme {
  fg(color: "success" | "text" | "muted", text: string): string;
}

interface WidgetComponent {
  render(width: number): string[];
  invalidate(): void;
}

interface WidgetFactory {
  (tui: { readonly requestRender: () => void }, theme: WidgetTheme): WidgetComponent;
}

interface WidgetUi {
  setWidget(id: string, factory: WidgetFactory, options: { readonly placement: "aboveEditor" }): void;
}

export interface SpeechWidget {
  attach(ui: WidgetUi): void;
  update(view: TranscriptView): void;
  clear(): void;
}

interface StyledPiece {
  readonly text: string;
  readonly color: "success" | "text" | undefined;
  readonly word: boolean;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function piecesFor(text: string, spokenEnd: number): StyledPiece[] {
  const pieces: StyledPiece[] = [];
  let cursor = 0;
  for (const span of wordSpans(text)) {
    if (span.start > cursor) pieces.push({ text: text.slice(cursor, span.start), color: undefined, word: false });
    pieces.push({ text: text.slice(span.start, span.end), color: span.end <= spokenEnd ? "success" : "text", word: true });
    cursor = span.end;
  }
  if (cursor < text.length) pieces.push({ text: text.slice(cursor), color: undefined, word: false });
  return pieces;
}

export function renderSpeechWidget(input: { readonly view: TranscriptView; readonly width: number; readonly theme: { fg(color: "success" | "text" | "muted", text: string): string } }): string[] {
  const width = Math.floor(input.width);
  if (!Number.isFinite(width) || width < 4) return [];
  const lines: string[] = [];
  let line = input.theme.fg("muted", "TTS ");
  let columns = 4;
  let hasContent = false;

  const newLine = (): void => {
    if (hasContent) line = line.replace(/ +$/u, "");
    lines.push(line);
    line = "";
    columns = 0;
    hasContent = false;
  };
  const append = (piece: StyledPiece, text: string): void => {
    line += piece.color === undefined ? text : input.theme.fg(piece.color, text);
    columns += Array.from(GRAPHEME_SEGMENTER.segment(text)).length;
    if (text.trim()) hasContent = true;
  };

  for (const piece of piecesFor(input.view.text, input.view.spokenEnd)) {
    const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(piece.text), (segment) => segment.segment);
    if (piece.word && graphemes.length <= width) {
      if (columns > 0 && columns + graphemes.length > width) newLine();
      append(piece, piece.text);
      continue;
    }
    for (const grapheme of graphemes) {
      if (grapheme === "\n" || grapheme === "\r") {
        newLine();
        continue;
      }
      if (!hasContent && /^\s+$/u.test(grapheme)) continue;
      if (columns + 1 > width) newLine();
      append(piece, grapheme);
    }
  }
  lines.push(line);
  return lines.slice(-8);
}

export function createSpeechWidget(): SpeechWidget {
  let attachedUi: WidgetUi | undefined;
  let view: TranscriptView | undefined;
  let requestRender: (() => void) | undefined;

  return {
    attach(ui) {
      if (attachedUi === ui) return;
      attachedUi = ui;
      ui.setWidget("tts", (tui, theme) => {
        requestRender = () => tui.requestRender();
        return {
          render(width) {
            return view ? renderSpeechWidget({ view, width, theme }) : [];
          },
          invalidate() {},
        };
      }, { placement: "aboveEditor" });
    },
    update(nextView) {
      view = nextView;
      requestRender?.();
    },
    clear() {
      view = undefined;
      requestRender?.();
    },
  };
}
