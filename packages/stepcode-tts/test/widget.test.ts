import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechHighlighter, highlightMarkdown, SPEECH_MARKER } from "../src/widget.ts";
import type { TranscriptView } from "../src/types.ts";

function view(text: string, spokenEnd: number): TranscriptView {
  return { text, spokenEnd, state: "speaking" };
}

test("highlightMarkdown marks spoken words in the assistant Markdown", () => {
  assert.equal(highlightMarkdown("Hello world", view("Hello world", 5)), `\`${SPEECH_MARKER}Hello\` world`);
});

test("highlightMarkdown fills the current word progressively", () => {
  assert.equal(highlightMarkdown("Hello world", view("Hello world", 3)), `\`${SPEECH_MARKER}Hel\`lo world`);
  assert.equal(highlightMarkdown("Hello world", view("Hello world", 8)), `\`${SPEECH_MARKER}Hello\` \`${SPEECH_MARKER}wo\`rld`);
});

test("highlightMarkdown maps normalized offsets through Markdown links", () => {
  const markdown = "Read [the guide](https://example.com) now.";
  const transcript = "Read the guide now.";
  assert.equal(
    highlightMarkdown(markdown, view(transcript, 8)),
    `\`${SPEECH_MARKER}Read\` [\`${SPEECH_MARKER}the\` guide](https://example.com) now.`,
  );
});

test("highlightMarkdown never marks fenced code", () => {
  const markdown = "Before.\n```js\nhidden words\n```\nAfter.";
  assert.equal(
    highlightMarkdown(markdown, view("Before. After.", 7)),
    `\`${SPEECH_MARKER}Before\`.\n\`\`\`js\nhidden words\n\`\`\`\nAfter.`,
  );
});

test("highlightMarkdown reuses existing inline code spans", () => {
  const markdown = "Use `Hello world` now.";
  assert.equal(
    highlightMarkdown(markdown, view("Use `Hello world` now.".replaceAll("`", ""), 9)),
    `\`${SPEECH_MARKER}Use\` \`${SPEECH_MARKER}Hello world\` now.`,
  );
});

test("highlightMarkdown waits for an inline code word to finish", () => {
  const markdown = "Use `Hello world` now.";
  assert.equal(
    highlightMarkdown(markdown, view("Use Hello world now.", 7)),
    `\`${SPEECH_MARKER}Use\` \`Hello world\` now.`,
  );
});

test("highlightMarkdown maps later text blocks by transcript offset", () => {
  assert.equal(
    highlightMarkdown("Second block.", view("First block. Second block.", 19)),
    `\`${SPEECH_MARKER}Second\` block.`,
  );
});

test("highlightMarkdown leaves pending and unmatched messages unchanged", () => {
  const markdown = "Hello world";
  assert.equal(highlightMarkdown(markdown, undefined), markdown);
  assert.equal(highlightMarkdown(markdown, view("Hello world", 0)), markdown);
  assert.equal(highlightMarkdown(markdown, view("Different text.", 5)), markdown);
});

test("highlightMarkdown coalesces adjacent Chinese words into one code span", () => {
  const text = "把手机留在屋里。";
  assert.equal(highlightMarkdown(text, view(text, 7)), `\`${SPEECH_MARKER}把手机留在屋里\`。`);
});

test("highlightMarkdown separates generated fences from adjacent inline code", () => {
  const markdown = "中文`npm`中文";
  const text = "中文npm中文";
  assert.equal(
    highlightMarkdown(markdown, view(text, text.length)),
    `\`${SPEECH_MARKER}中文\`\u200b\`${SPEECH_MARKER}npm\`\u200b\`${SPEECH_MARKER}中文\``,
  );
});

test("highlightMarkdown never marks skiptts content", () => {
  const markdown = "Read <skiptts>/private/path.ts</skiptts> now.";
  const text = "Read now.";
  assert.equal(highlightMarkdown(markdown, view(text, text.length)), `\`${SPEECH_MARKER}Read\` <skiptts>/private/path.ts</skiptts> \`${SPEECH_MARKER}now\`.`);
});

test("speech highlighter attaches a hidden render trigger and clears its view", () => {
  interface Component { render(width: number): string[]; invalidate(): void }
  interface Factory { (tui: { requestRender(force?: boolean): void }, theme: unknown): Component }
  let factory: Factory | undefined;
  let attachments = 0;
  let renders = 0;
  const ui = {
    setWidget(id: string, nextFactory: Factory, options: { placement: "aboveEditor" }) {
      assert.equal(id, "tts");
      assert.equal(options.placement, "aboveEditor");
      factory = nextFactory;
      attachments++;
    },
  };
  const highlighter = createSpeechHighlighter();
  highlighter.attach(ui);
  highlighter.attach(ui);
  assert.equal(attachments, 1);
  assert.ok(factory);

  const component = factory({ requestRender: () => { renders++; } }, {});
  assert.deepEqual(component.render(80), []);
  highlighter.update(view("Hello", 5));
  assert.equal(renders, 1);
  assert.equal(highlighter.transform("Hello"), `\`${SPEECH_MARKER}Hello\``);
  assert.deepEqual(component.render(80), []);
  highlighter.clear();
  assert.equal(renders, 2);
  assert.equal(highlighter.transform("Hello"), "Hello");
});

test("speech highlighter keeps completed messages green after a new view", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("First", 5));
  highlighter.update(view("Second", 0));
  assert.equal(highlighter.transform("First"), `\`${SPEECH_MARKER}First\``);
  assert.equal(highlighter.transform("Second"), "Second");
});

test("speech highlighter hides skiptts tags but keeps their content visible", () => {
  const highlighter = createSpeechHighlighter();
  assert.equal(highlighter.transform("Read <skiptts>/private/path.ts</skiptts> now."), "Read /private/path.ts now.");
});
