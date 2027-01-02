import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import type { ExtensionAPI, ExtensionContext } from "@step-harness/coding-agent";
import { SKIPTTS_INSTRUCTION } from "../src/instruction.ts";
import { cleanup, tempDir } from "./helpers.ts";

const hostModule = `data:text/javascript,${encodeURIComponent('export function getAgentDir() { return process.env.STEP_CODING_AGENT_DIR ?? ""; }')}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@step-harness/coding-agent") return { url: hostModule, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { registerStepCodeTts } = await import("../src/register.ts");

function context(mode: "tui" | "rpc" | "print"): ExtensionContext {
  const theme = { fg: (_color: string, text: string) => text };
  return {
    mode,
    hasUI: mode === "tui",
    isIdle: () => true,
    sessionManager: { getBranch: () => [] },
    ui: {
      theme: { name: "test" },
      getTheme: () => theme,
      setTheme: () => {},
      setStatus: () => {},
      notify: () => {},
      select: async () => undefined,
      confirm: async () => false,
      input: async () => undefined,
      setWidget: () => {},
    },
  };
}

async function registered(t: TestContext, enabled: boolean) {
  const dir = await tempDir("register-");
  const previous = process.env.STEP_CODING_AGENT_DIR;
  process.env.STEP_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.STEP_CODING_AGENT_DIR;
    else process.env.STEP_CODING_AGENT_DIR = previous;
    await cleanup(dir);
  });
  await writeFile(`${dir}/stepcode-tts.json`, JSON.stringify({ enabled }));
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const pi: ExtensionAPI = {
    registerCommand: () => {},
    registerMarkdownTransformer: () => {},
    on: (event, handler) => { handlers.set(event, handler as (event: unknown, ctx: ExtensionContext) => unknown); },
  };
  registerStepCodeTts(pi);
  return { handlers };
}

function systemPrompt(result: unknown): string {
  assert.ok(result !== null && typeof result === "object" && "systemPrompt" in result);
  assert.ok(typeof result.systemPrompt === "string");
  return result.systemPrompt;
}

test("registration invalidates only completed session tree and compact changes", async (t) => {
  const f = await registered(t, true);
  const sessionEvents = [...f.handlers.keys()].filter((event) => event.startsWith("session_"));
  assert.deepEqual(sessionEvents, ["session_start", "session_tree", "session_compact", "session_shutdown"]);
  for (const event of ["session_before_switch", "session_before_fork", "session_before_tree", "session_before_compact", "session_compact_failed"]) {
    assert.equal(f.handlers.has(event), false, event);
  }
});

test("before_agent_start injects skiptts instructions only for enabled TUI sessions", async (t) => {
  const enabled = await registered(t, true);
  const tui = context("tui");
  await enabled.handlers.get("session_start")?.({}, tui);
  const before = enabled.handlers.get("before_agent_start");
  assert.ok(before);
  assert.equal(systemPrompt(before({ systemPrompt: "base" }, tui)).includes(SKIPTTS_INSTRUCTION), true);
  assert.equal(systemPrompt(before({ systemPrompt: "base" }, context("rpc"))), "base");
  assert.equal(systemPrompt(before({ systemPrompt: "base" }, context("print"))), "base");

  const disabled = await registered(t, false);
  const disabledTui = context("tui");
  await disabled.handlers.get("session_start")?.({}, disabledTui);
  const disabledBefore = disabled.handlers.get("before_agent_start");
  assert.ok(disabledBefore);
  assert.equal(systemPrompt(disabledBefore({ systemPrompt: "base" }, disabledTui)), "base");
});
