import test from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext, Theme } from "@step-harness/coding-agent";
import { createHostAdapter } from "../src/host-adapter.ts";
import type { TranscriptView } from "../src/types.ts";
import { SPEECH_MARKER } from "../src/widget.ts";

function fixture() {
  const colors: string[] = [];
  const themes: Theme[] = [];
  let current: Theme = {
    fg(color, text) { colors.push(color); return `${color}:${text}`; },
  };
  themes.push(current);
  const branch: { id: string; type: string; message: unknown }[] = [];
  const ctx = {
    sessionManager: { getBranch: () => branch },
    ui: {
      theme: { name: "test" },
      getTheme: () => current,
      setTheme: (theme: Theme) => { themes.push(theme); current = theme; },
      setWidget: () => {},
      setStatus: () => {},
      notify: () => {},
    },
  } as unknown as ExtensionContext;
  return { ctx, branch, themes, colors, setTheme(theme: Theme) { current = theme; } };
}

test("host patches each theme once across attaches", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const original = f.themes[0]!.fg;
  assert.equal(f.themes.length, 2);
  host.clearTranscript();
  host.attach(f.ctx);
  assert.equal(f.themes.length, 2);
  assert.equal(f.themes[0]!.fg, original);
  assert.equal(f.themes[0]!.fg("mdCode", `${SPEECH_MARKER}Hello`), `\u200bsuccess:Hello`);
  assert.deepEqual(f.colors, ["success"]);

  const next: Theme = { fg: (color, text) => `${color}:${text}` };
  f.setTheme(next);
  host.attach(f.ctx);
  assert.equal(f.themes.length, 3);
  host.attach(f.ctx);
  assert.equal(f.themes.length, 3);
});

test("host reapplies the theme when meaningful transcript fields change", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const initial: TranscriptView = { entryId: "first", messageId: "message-1", text: "Hi.", spokenEnd: 0, state: "waiting" };
  assert.equal(f.themes.length, 2);

  host.updateTranscript(initial);
  assert.equal(f.themes.length, 3);
  host.updateTranscript({ ...initial, text: "Hi there." });
  assert.equal(f.themes.length, 4);
  host.updateTranscript({ ...initial, text: "Hi there.", entryId: "second" });
  assert.equal(f.themes.length, 5);
  host.updateTranscript({ ...initial, text: "Hi there.", entryId: "second", messageId: "message-2" });
  assert.equal(f.themes.length, 6);
  host.updateTranscript({ ...initial, text: "Hi there.", entryId: "second", messageId: "message-2", state: "speaking" });
  assert.equal(f.themes.length, 7);
});

test("host does not reapply the theme for an identical duplicate transcript update", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const view: TranscriptView = { entryId: "first", messageId: "message-1", text: "Hi.", spokenEnd: 3, state: "waiting" };

  host.updateTranscript(view);
  assert.equal(f.themes.length, 3);
  host.updateTranscript({ ...view });
  assert.equal(f.themes.length, 3);
});

test("host reapplies the theme when spokenEnd changes", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const view: TranscriptView = { entryId: "first", text: "Hi.", spokenEnd: 0, state: "speaking" };

  host.updateTranscript(view);
  assert.equal(f.themes.length, 3);
  host.updateTranscript({ ...view, spokenEnd: 3 });
  assert.equal(f.themes.length, 4);
});

test("host clear resets transcript update dedupe state", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const view: TranscriptView = { entryId: "first", text: "Hi.", spokenEnd: 3, state: "waiting" };

  host.updateTranscript(view);
  assert.equal(f.themes.length, 3);
  host.clearTranscript();
  host.updateTranscript({ ...view });
  assert.equal(f.themes.length, 4);
});

test("host passes streaming context through to the highlighter", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  host.updateTranscript({ entryId: "first", text: "Hello", spokenEnd: 0, state: "waiting" });
  host.updateTranscript({ entryId: "second", text: "Hello", spokenEnd: 5, state: "waiting" });
  const context = { messageType: "assistant", isStreaming: true, availableWidth: 80 } as const;
  assert.equal(host.transformMarkdown("Hello", context), `\`${SPEECH_MARKER}Hello\``);
  assert.equal(host.transformMarkdown("Hello", { ...context, isStreaming: false }), "Hello");
  assert.equal(host.transformMarkdown("Hello", { ...context, messageType: "user" }), "Hello");
});

test("host leaves ambiguous completed identical messages uncolored", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  host.updateTranscript({ entryId: "first", text: "Hello", spokenEnd: 5, state: "waiting" });
  host.updateTranscript({ entryId: "second", text: "Hello", spokenEnd: 0, state: "waiting" });
  assert.equal(host.transformMarkdown("Hello", { messageType: "assistant", isStreaming: false, availableWidth: 80 }), "Hello");
});

test("host hides skiptts tags in user Markdown without highlighting", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const text = "Read /private/path.ts now.";
  host.updateTranscript({ entryId: "spoken", text, spokenEnd: text.length, state: "waiting" });
  assert.equal(
    host.transformMarkdown("Read <skiptts>/private/path.ts</skiptts> now.", { messageType: "user", isStreaming: false, availableWidth: 80 }),
    text,
  );
});

test("host hides skiptts tags in assistant-thinking Markdown without highlighting", () => {
  const f = fixture();
  const host = createHostAdapter();
  host.attach(f.ctx);
  const text = "Read /private/path.ts now.";
  host.updateTranscript({ entryId: "spoken", text, spokenEnd: text.length, state: "waiting" });
  assert.equal(
    host.transformMarkdown("Read <skiptts>/private/path.ts</skiptts> now.", { messageType: "assistant-thinking", isStreaming: false, availableWidth: 80 }),
    text,
  );
});
