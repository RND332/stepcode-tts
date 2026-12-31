import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechWidget, renderSpeechWidget } from "../src/widget.ts";
import type { TranscriptView } from "../src/types.ts";

const theme = { fg: (color: "success" | "text" | "muted", text: string) => `[${color}]${text}[/${color}]` };

function visible(lines: readonly string[]): readonly string[] {
  return lines.map((line) => line.replace(/\[[a-z]+\]|\[\/[a-z]+\]/g, ""));
}

test("renderSpeechWidget colors spoken and pending words", () => {
  const view: TranscriptView = { text: "Hello world", spokenEnd: 5, state: "speaking" };
  assert.deepEqual(renderSpeechWidget({ view, width: 80, theme }), [
    "[muted]TTS [/muted][success]Hello[/success] [text]world[/text]",
  ]);
});

test("renderSpeechWidget wraps at widths without exceeding them", () => {
  const view: TranscriptView = { text: "Hello world again", spokenEnd: 5, state: "speaking" };
  const lines = renderSpeechWidget({ view, width: 12, theme });
  assert.deepEqual(visible(lines), ["TTS Hello", "world again"]);
  assert.ok(lines.every((line) => visible([line])[0]!.length <= 12));
});

test("renderSpeechWidget splits long words by grapheme", () => {
  const view: TranscriptView = { text: "👋👋👋👋👋👋👋👋👋", spokenEnd: 0, state: "speaking" };
  const lines = renderSpeechWidget({ view, width: 6, theme });
  assert.deepEqual(visible(lines), ["TTS 👋👋", "👋👋👋👋👋👋", "👋"]);
  assert.ok(lines.every((line) => Array.from(visible([line])[0] ?? "").length <= 6));
});

test("renderSpeechWidget shows at most the last eight wrapped lines", () => {
  const view: TranscriptView = { text: Array.from({ length: 14 }, (_, index) => `word${index}`).join(" "), spokenEnd: 0, state: "waiting" };
  const lines = renderSpeechWidget({ view, width: 10, theme });
  assert.equal(lines.length, 8);
  assert.ok(visible(lines).at(-1)?.includes("word13"));
});

test("renderSpeechWidget handles narrow and empty views", () => {
  const empty: TranscriptView = { text: "", spokenEnd: 0, state: "waiting" };
  assert.deepEqual(renderSpeechWidget({ view: empty, width: 80, theme }), ["[muted]TTS [/muted]"]);
  assert.deepEqual(renderSpeechWidget({ view: empty, width: 3, theme }), []);
});

test("speech widget attaches once, stores plain views, renders, and clears", () => {
  interface Component { render(width: number): string[]; invalidate(): void }
  interface Factory { (tui: { requestRender(): void }, theme: typeof theme): Component }
  let factory: Factory | undefined;
  let renders = 0;
  const placements: string[] = [];
  const ui = {
    setWidget(id: string, nextFactory: Factory, options: { placement: "aboveEditor" }) {
      assert.equal(id, "tts");
      factory = nextFactory;
      placements.push(options.placement);
    },
  };
  const widget = createSpeechWidget();
  widget.attach(ui);
  widget.attach(ui);
  assert.deepEqual(placements, ["aboveEditor"]);
  assert.ok(factory);

  const component = factory({ requestRender: () => { renders++; } }, theme);
  const view: TranscriptView = { text: "Hello", spokenEnd: 5, state: "speaking" };
  widget.update(view);
  assert.equal(renders, 1);
  assert.deepEqual(component.render(80), ["[muted]TTS [/muted][success]Hello[/success]"]);
  component.invalidate();
  assert.deepEqual(component.render(80), ["[muted]TTS [/muted][success]Hello[/success]"]);
  widget.clear();
  assert.equal(renders, 2);
  assert.deepEqual(component.render(80), []);
});
