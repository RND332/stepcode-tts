import test from "node:test";
import assert from "node:assert/strict";
import { assistant, fakeHost } from "./helpers.ts";
import { captureBranch, chunkSpeechText, prepareSpeechText, selectFinalAssistant, selectionToSpeech } from "../src/text.ts";

test("branch baseline selects only a new final assistant and rejects old entries", () => {
  const old = { id: "old", type: "message", message: assistant("Old reply.") };
  const host = fakeHost([old]);
  const mark = captureBranch(host.ctx);
  assert.equal(selectFinalAssistant(mark, host.ctx), undefined);
  host.persist(assistant("New reply."), "new");
  assert.deepEqual(selectFinalAssistant(mark, host.ctx), { entryId: "new", text: "New reply." });
  host.state.branch = [{ id: "different", type: "message", message: assistant("Other branch.") }];
  assert.equal(selectFinalAssistant(mark, host.ctx), undefined);
});

test("assistant selection requires assistant role, stop, and text blocks only", () => {
  const invalid = [
    assistant("User.", { role: "user" }),
    assistant("Length.", { stopReason: "length" }),
    assistant("Tool.", { content: [{ type: "toolCall", id: "tool", name: "x", arguments: {} }] }),
    assistant("Mixed.", { content: [{ type: "text", text: "ok" }, { type: "toolCall" }] }),
    assistant("Empty.", { content: [] }),
  ];
  for (const message of invalid) {
    const host = fakeHost();
    const mark = captureBranch(host.ctx);
    host.persist(message, "entry");
    assert.equal(selectFinalAssistant(mark, host.ctx), undefined);
  }
  const host = fakeHost();
  const mark = captureBranch(host.ctx);
  host.persist(assistant("Multiple.", { content: [{ type: "text", text: "One." }, { type: "text", text: "Two." }] }), "entry");
  assert.equal(selectFinalAssistant(mark, host.ctx)?.text, "One.\nTwo.");
});

test("assistant selection ignores thinking blocks and trailing host trace entries", () => {
  const host = fakeHost();
  const mark = captureBranch(host.ctx);
  host.persist(assistant("Final answer.", { content: [
    { type: "thinking", thinking: "private reasoning" },
    { type: "text", text: "Final answer." },
  ] }), "assistant");
  host.append({ id: "turn-trace", type: "step.turn" });
  assert.deepEqual(selectFinalAssistant(mark, host.ctx), { entryId: "assistant", text: "Final answer." });
});

test("speech preparation removes code, Markdown targets, and literal parentheses", () => {
  const input = [
    "# Heading", "", "```ts", "const secret = true;", "```", "", "Read [the docs](https://private.example/path) and ![image](https://private.example/img.png).",
    "Use `inlineCode`, **bold**, _emphasis_, and (spoken words).", "> A quote.", "- A list item.",
  ].join("\n");
  assert.equal(prepareSpeechText(input), "Heading Read the docs and image. Use inlineCode, bold, emphasis, and spoken words. A quote. A list item.");
  assert.equal(prepareSpeechText("(cold laugh) Hello (world)."), "cold laugh Hello world.");
  assert.equal(prepareSpeechText("Hello(world)."), "Hello world.");
  assert.equal(prepareSpeechText("Before\n```ts\nconst hidden = true;\nno close"), "Before");
  assert.equal(prepareSpeechText("snake_case and _emphasis_"), "snake_case and emphasis");
  assert.equal(prepareSpeechText(" \n\t "), "");
});

test("speech preparation removes skiptts spans and preserves surrounding prose", () => {
  assert.equal(prepareSpeechText("Read <skiptts>/private/path.ts</skiptts> now."), "Read now.");
  assert.equal(prepareSpeechText("Before <skiptts>hidden"), "Before");
  assert.equal(prepareSpeechText("A <skiptts>one</skiptts> B <skiptts>two</skiptts> C"), "A B C");
});

test("speech selection skips empty and over-8000-code-point text", () => {
  assert.deepEqual(selectionToSpeech(undefined), { kind: "skip", code: "no_assistant" });
  assert.deepEqual(selectionToSpeech({ entryId: "a", text: "```\ncode\n```" }), { kind: "skip", code: "empty_text" });
  assert.deepEqual(selectionToSpeech({ entryId: "a", text: "😀".repeat(8001) }), { kind: "skip", code: "too_long" });
  assert.equal(selectionToSpeech({ entryId: "a", text: "😀".repeat(8000) }).kind, "ready");
});

test("chunking handles 1000 and 1001 code points deterministically", () => {
  const exact = "a".repeat(1000);
  assert.deepEqual(chunkSpeechText(exact), [exact]);
  const over = `${exact}b`;
  const chunks = chunkSpeechText(over);
  assert.deepEqual(chunks, [`${exact}`, "b"]);
  assert.deepEqual(chunks, chunkSpeechText(over));
  assert.equal(chunks.join(""), over);
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 1000);
});

test("chunking keeps emoji and combining-mark graphemes intact", () => {
  const family = "👨‍👩‍👧‍👦";
  const combined = "e\u0301";
  const text = `${family.repeat(300)}${combined.repeat(300)}`;
  const chunks = chunkSpeechText(text, 100);
  assert.equal(chunks.join(""), text);
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 100);
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const expected = [...segments.segment(text)].map((entry) => entry.segment);
  const actual = chunks.flatMap((chunk) => [...segments.segment(chunk)].map((entry) => entry.segment));
  assert.deepEqual(actual, expected);
});

test("chunking prefers CJK sentence and word boundaries and splits long tokens", () => {
  const cjk = `${"甲".repeat(999)}。${"乙".repeat(100)}`;
  assert.deepEqual(chunkSpeechText(cjk), [`${"甲".repeat(999)}。`, "乙".repeat(100)]);
  const words = "word ".repeat(400);
  const chunks = chunkSpeechText(words);
  assert.equal(chunks.join(""), words);
  assert.ok(chunks.every((chunk) => Array.from(chunk).length <= 1000));
  assert.ok(chunks[0]?.endsWith(" "));
  const longToken = "x".repeat(2501);
  assert.deepEqual(chunkSpeechText(longToken), [longToken.slice(0, 1000), longToken.slice(1000, 2000), longToken.slice(2000)]);
});
