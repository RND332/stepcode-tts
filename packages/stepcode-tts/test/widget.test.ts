import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechHighlighter, highlightMarkdown, SPEECH_MARKER } from "../src/widget.ts";
import type { TranscriptIdentity, TranscriptView } from "../src/types.ts";

type ViewIdentity = TranscriptIdentity & { readonly streamId?: number };

function view(text: string, spokenEnd: number, identity: ViewIdentity = {}): TranscriptView {
  return { text, spokenEnd, state: "speaking", ...identity };
}

function assistantContext(isStreaming: boolean) {
  return { messageType: "assistant", isStreaming, availableWidth: 80 } as const;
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
  const renderForces: Array<boolean | undefined> = [];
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

  const component = factory({ requestRender: (force) => { renders++; renderForces.push(force); } }, {});
  assert.deepEqual(component.render(80), []);
  highlighter.update(view("Hello", 5));
  assert.equal(renders, 1);
  assert.deepEqual(renderForces, [true]);
  assert.equal(highlighter.transform("Hello", assistantContext(false)), `\`${SPEECH_MARKER}Hello\``);
  assert.deepEqual(component.render(80), []);
  highlighter.clear();
  assert.equal(renders, 2);
  assert.deepEqual(renderForces, [true, undefined]);
  assert.equal(highlighter.transform("Hello", assistantContext(false)), "Hello");
});

test("speech highlighter keeps a unique completed message green with the real host context", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("First", 5));
  highlighter.update(view("Second", 0));
  assert.equal(highlighter.transform("First", assistantContext(false)), `\`${SPEECH_MARKER}First\``);
  assert.equal(highlighter.transform("Second", assistantContext(false)), "Second");
});

test("speech highlighter hides skiptts tags but keeps their content visible", () => {
  const highlighter = createSpeechHighlighter();
  assert.equal(highlighter.transform("Read <skiptts>/private/path.ts</skiptts> now.", assistantContext(false)), "Read /private/path.ts now.");
});

test("speech highlighter keeps distinct entry IDs with the same timestamp in history", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello", 0, { entryId: "first", messageId: "123" }));
  highlighter.update(view("Hello", 5, { entryId: "second", messageId: "123" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), "Hello");
  assert.equal(highlighter.transform("Hello", assistantContext(true)), `\`${SPEECH_MARKER}Hello\``);
});

test("speech highlighter does not guess between identical messages with different progress", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello", 5, { entryId: "first" }));
  highlighter.update(view("Hello", 0, { entryId: "second" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), "Hello");
  assert.equal(highlighter.transform("Hello", assistantContext(true)), "Hello");
});

test("speech highlighter prefers exact completed messages over prefix-related messages", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello world", 11, { entryId: "first" }));
  highlighter.update(view("Hello", 5, { entryId: "second" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), `\`${SPEECH_MARKER}Hello\``);
  assert.equal(highlighter.transform("Hello world", assistantContext(false)), `\`${SPEECH_MARKER}Hello\` \`${SPEECH_MARKER}world\``);
});

test("speech highlighter prefers a view-text prefix over a substring match", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello world today", 17, { entryId: "substring" }));
  highlighter.update(view("Hello", 5, { entryId: "prefix" }));
  assert.equal(highlighter.transform("Hello world", assistantContext(false)), `\`${SPEECH_MARKER}Hello\` world`);
});

test("speech highlighter keeps a unique substring match", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("First block. Second block.", 26, { entryId: "first" }));
  assert.equal(highlighter.transform("Second block.", assistantContext(false)), `\`${SPEECH_MARKER}Second\` \`${SPEECH_MARKER}block\`.`);
});

test("speech highlighter keeps legacy text fallback only for unidentified views", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello", 5));
  highlighter.update(view("Hello", 5, { entryId: "identified" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), `\`${SPEECH_MARKER}Hello\``);
});

test("speech highlighter requires matching entry IDs before falling back to message IDs", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hello", 0, { messageId: "123" }));
  highlighter.update(view("Different", 9, { entryId: "first", messageId: "123" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), "Hello");
  assert.equal(highlighter.transform("Different", assistantContext(false)), `\`${SPEECH_MARKER}Different\``);

  highlighter.update(view("Hello", 5, { messageId: "123" }));
  assert.equal(highlighter.transform("Hello", assistantContext(false)), `\`${SPEECH_MARKER}Hello\``);
  assert.equal(highlighter.transform("Different", assistantContext(false)), `\`${SPEECH_MARKER}Different\``);
});

test("speech highlighter merges a message promoted to an entry ID", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hi.", 0, { messageId: "response-1" }));
  highlighter.update(view("Hi.", 3, { entryId: "entry-1", messageId: "response-1" }));
  assert.equal(highlighter.transform("Hi.", assistantContext(false)), `\`${SPEECH_MARKER}Hi\`.`);
});

test("speech highlighter merges a stream promoted from no host ID to an entry ID", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hi.", 0, { streamId: 7 }));
  highlighter.update(view("Hi.", 3, { streamId: 7, entryId: "entry-1" }));
  assert.equal(highlighter.transform("Hi.", assistantContext(false)), `\`${SPEECH_MARKER}Hi\`.`);
});

test("speech highlighter keeps distinct streams with identical text and message IDs separate", () => {
  const highlighter = createSpeechHighlighter();
  highlighter.update(view("Hi.", 0, { streamId: 7, messageId: "response-1" }));
  highlighter.update(view("Hi.", 3, { streamId: 8, messageId: "response-1" }));
  assert.equal(highlighter.transform("Hi.", assistantContext(false)), "Hi.");
  assert.equal(highlighter.transform("Hi.", assistantContext(true)), `\`${SPEECH_MARKER}Hi\`.`);
});
