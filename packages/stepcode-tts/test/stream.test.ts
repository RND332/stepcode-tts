import test from "node:test";
import assert from "node:assert/strict";
import { createAssistantStream, type AssistantStream } from "../src/stream.ts";
import { hardCutSpeechText, prepareSpeechText } from "../src/text.ts";
import type { PhraseDraft } from "../src/types.ts";

const branchMark = { manager: {}, entryIds: [] };

function create(id = 1): AssistantStream {
  return createAssistantStream({ id, generation: 0, branchMark });
}

function update(type: string, fields: Record<string, unknown> = {}): unknown {
  return { assistantMessageEvent: { type, ...fields } };
}

function delta(contentIndex: number, text: string): unknown {
  return update("text_delta", { contentIndex, delta: text });
}

function finalMessage(...texts: string[]): unknown {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "hidden" },
      ...texts.map((text) => ({ type: "text", text })),
      { type: "toolCall", name: "hidden", arguments: {} },
    ],
  };
}

function texts(phrases: readonly PhraseDraft[]): readonly string[] {
  return phrases.map((phrase) => phrase.text);
}

test("stream emits sentence boundaries incrementally with UTF-16 transcript offsets", () => {
  const stream = create(7);
  assert.equal(stream.id, 7);
  assert.deepEqual(stream.push(delta(0, "Hello")), []);
  assert.deepEqual(stream.push(delta(0, " world.")), []);
  const first = stream.push(delta(0, " "));
  assert.deepEqual(texts(first), ["Hello world."]);
  assert.deepEqual(first[0], { text: "Hello world.", transcriptStart: 0, transcriptEnd: 12 });
  assert.equal(stream.transcript, "Hello world.");

  const second = stream.push(delta(0, "Next sentence. "));
  assert.deepEqual(texts(second), ["Next sentence."]);
  assert.deepEqual(second[0], { text: "Next sentence.", transcriptStart: 13, transcriptEnd: 27 });
  const tail = stream.push(delta(0, "Tail"));
  assert.deepEqual(texts(stream.flush()), ["Tail"]);
  assert.deepEqual(tail, []);
  assert.equal(stream.transcript, "Hello world. Next sentence. Tail");
  assert.deepEqual(stream.flush(), []);
});

test("stream emits Chinese sentences without waiting for whitespace", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "第一句。第二句。"))), ["第一句。", "第二句。"]);
  assert.equal(stream.transcript, "第一句。第二句。");
});

test("stream idle flush withholds a trailing partial word until text completes", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "Hel"))), []);
  assert.deepEqual(texts(stream.flushIdle()), []);
  assert.equal(stream.transcript, "");
  assert.deepEqual(texts(stream.push(delta(0, "lo."))), []);
  assert.deepEqual(texts(stream.flush()), ["Hello."]);
  assert.equal(stream.transcript, "Hello.");
  assert.deepEqual(stream.flushIdle(), []);
});

test("stream idle flush emits a trailing word after whitespace", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "Hello "))), []);
  assert.deepEqual(texts(stream.flushIdle()), ["Hello"]);
  assert.equal(stream.transcript, "Hello");
  assert.deepEqual(texts(stream.push(delta(0, "world."))), []);
  assert.deepEqual(texts(stream.flush()), ["world."]);
  assert.equal(stream.transcript, "Hello world.");
});

test("stream never speaks skiptts content split across deltas", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "Before <ski"))), []);
  assert.deepEqual(texts(stream.push(delta(0, "ptts>/private/path.ts</ski"))), []);
  assert.deepEqual(texts(stream.push(delta(0, "ptts> after. "))), ["Before after."]);
  assert.equal(stream.transcript, "Before after.");
});

test("stream tracks multiple text blocks in first-seen order", () => {
  const stream = create();
  assert.deepEqual(stream.push(delta(0, "First block.")), []);
  assert.deepEqual(stream.push(delta(1, "Second block.")), []);
  const phrases = stream.push(update("text_end", { contentIndex: 1 }));
  assert.deepEqual(texts(phrases), ["First block.", "Second block."]);
  assert.equal(stream.transcript, "First block. Second block.");
  assert.deepEqual(phrases.map(({ transcriptStart, transcriptEnd }) => [transcriptStart, transcriptEnd]), [[0, 12], [13, 26]]);
});

test("stream ignores thinking and tool calls but flushes before a tool call", () => {
  const stream = create();
  assert.deepEqual(stream.push(update("thinking_delta", { contentIndex: 0, delta: "secret" })), []);
  assert.deepEqual(stream.push(update("toolcall_delta", { contentIndex: 0, delta: "secret" })), []);
  assert.deepEqual(stream.push(delta(0, "Before tool.")), []);
  assert.deepEqual(texts(stream.push(update("toolcall_start", { contentIndex: 1 }))), ["Before tool."]);
  assert.deepEqual(stream.push(delta(0, "After.")), []);
  assert.deepEqual(texts(stream.flush()), ["After."]);
  assert.equal(stream.transcript, "Before tool. After.");
});

test("stream rejects malformed text deltas at the boundary", () => {
  const stream = create();
  for (const event of [
    update("text_delta", { contentIndex: -1, delta: "bad" }),
    update("text_delta", { contentIndex: 1.5, delta: "bad" }),
    update("text_delta", { contentIndex: "0", delta: "bad" }),
    update("text_delta", { contentIndex: 0, delta: 4 }),
    null,
    {},
  ]) assert.deepEqual(stream.push(event), []);
  assert.equal(stream.transcript, "");
});

test("stream never speaks fenced code split across chunks", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "Before.\n`"))), ["Before."]);
  assert.deepEqual(stream.push(delta(0, "``\nconst secret = 1;\n```\nAfter.")), []);
  assert.deepEqual(texts(stream.flush()), ["After."]);
  assert.equal(stream.transcript, "Before. After.");
  assert.equal(stream.transcript.includes("secret"), false);
});

test("stream drops an unclosed fenced code tail", () => {
  const stream = create();
  assert.deepEqual(texts(stream.push(delta(0, "Visible.\n~~~\nsecret"))), ["Visible."]);
  assert.deepEqual(stream.flush(), []);
  assert.deepEqual(stream.flush(), []);
});

test("stream enforces a grapheme-safe normalized hard limit", () => {
  const stream = create();
  const first = stream.push(delta(0, "a".repeat(1001)));
  assert.deepEqual(texts(first), ["a".repeat(1000)]);
  assert.deepEqual(texts(stream.flush()), ["a"]);
  assert.equal(stream.transcript.length, 1001);

  const emoji = create();
  const emojiPhrases = emoji.push(delta(0, "👋".repeat(1001)));
  assert.equal(Array.from(emojiPhrases[0]?.text ?? "").length, 1000);
  assert.deepEqual(texts(emoji.flush()), ["👋"]);
});

test("stream applies the speech limit only to eligible text", () => {
  const stream = create();
  stream.push(delta(0, `${"x".repeat(4000)}<skiptts>${"y".repeat(4001)}</skiptts>`));
  assert.equal(stream.rawLimitExceeded, false);
  assert.equal(stream.rawCodePointLength, 4000 + 4001 + "<skiptts>".length + "</skiptts>".length);
  assert.ok(Array.from(stream.rawPrefix).length <= 32000);
  assert.equal(stream.transcript.includes("y"), false);
  assert.equal(texts(stream.push(delta(0, "Visible. "))).at(-1), "Visible.");
  assert.equal(stream.transcript, `${"x".repeat(4000)}Visible.`);
});

test("stream keeps filtering after the raw retention limit", () => {
  const stream = create();
  stream.push(delta(0, `<skiptts>${"x".repeat(32001)}</skiptts>`));
  assert.equal(stream.rawLimitExceeded, true);
  assert.equal(stream.transcript, "");
  assert.deepEqual(texts(stream.push(delta(0, "Visible. "))), ["Visible."]);
  assert.equal(stream.transcript, "Visible.");
});

test("stream uses shared hard cuts at word boundaries", () => {
  const stream = create();
  const input = "word ".repeat(400);
  const phrases = stream.push(delta(0, input));
  assert.equal(phrases[0]?.text, prepareSpeechText(hardCutSpeechText(input)));
  assert.ok(Array.from(phrases[0]?.text ?? "").length <= 1000);
});

test("finish speaks authoritative text when no deltas arrived and is idempotent", () => {
  const stream = create();
  const result = stream.finish(finalMessage("Final ", "answer."));
  assert.equal(result.reconciliation, "no_deltas");
  assert.deepEqual(texts(result.phrases), ["Final answer."]);
  assert.equal(stream.transcript, "Final answer.");
  assert.deepEqual(stream.finish(finalMessage("Different.")), result);
  assert.deepEqual(stream.push(delta(0, "ignored")), []);
  assert.deepEqual(stream.flush(), []);
});

test("finish reconciles equal, suffix, and divergent final text", () => {
  const matched = create();
  matched.push(delta(0, "Hello"));
  const matchedResult = matched.finish(finalMessage("Hello"));
  assert.equal(matchedResult.reconciliation, "matched");
  assert.deepEqual(texts(matchedResult.phrases), ["Hello"]);

  const suffix = create();
  suffix.push(delta(0, "Hello"));
  const suffixResult = suffix.finish(finalMessage("Hello world."));
  assert.equal(suffixResult.reconciliation, "suffix_appended");
  assert.deepEqual(texts(suffixResult.phrases), ["Hello world."]);
  assert.equal(suffix.transcript, "Hello world.");

  const divergent = create();
  divergent.push(delta(0, "Hello. "));
  divergent.push(delta(0, "streamed"));
  const divergentResult = divergent.finish(finalMessage("Different."));
  assert.equal(divergentResult.reconciliation, "mismatch");
  assert.deepEqual(texts(divergentResult.phrases), ["streamed"]);
  assert.equal(divergent.transcript, "Hello. streamed");
});

test("finish can replace divergent text before any speech was emitted", () => {
  const stream = create();
  stream.push(delta(0, "draft"));
  const result = stream.finish(finalMessage("Authoritative."));
  assert.equal(result.reconciliation, "mismatch");
  assert.deepEqual(texts(result.phrases), ["Authoritative."]);
  assert.equal(stream.transcript, "Authoritative.");
});

test("finish resets raw accounting when replacing 4000 draft code points with 5000 final code points", () => {
  const stream = create();
  const draft = " ".repeat(4000);
  const final = "a".repeat(5000);
  assert.deepEqual(stream.push(delta(0, draft)), []);
  assert.equal(stream.rawCodePointLength, 4000);

  const result = stream.finish(finalMessage(final));
  assert.equal(result.reconciliation, "mismatch");
  assert.equal(stream.rawCodePointLength, 5000);
  assert.equal(stream.rawPrefix, final);
  assert.equal(stream.rawLimitExceeded, false);
  assert.equal(stream.transcript, final);
  assert.equal(result.phrases.map((phrase) => phrase.text).join(""), final);
});
