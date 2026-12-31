import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSettingsStore, DEFAULT_PLAYER, DEFAULT_SETTINGS, parseSettings } from "../src/settings.ts";
import { cleanup, tempDir } from "./helpers.ts";

test("settings defaults and malformed input are defensive", () => {
  assert.deepEqual(DEFAULT_SETTINGS, { enabled: false, voice: "elegantgentle-female", player: DEFAULT_PLAYER });
  for (const text of ["", "{", "null", "[]", '"enabled"', '{"enabled":"true"}', '{"voice":""}', '{"player":{"command":"","args":[1]}}']) {
    assert.deepEqual(parseSettings(text), DEFAULT_SETTINGS, text);
  }
  assert.deepEqual(parseSettings('{"enabled":true,"voice":"custom-voice","player":{"command":"custom-player","args":["--flag"]}}'), {
    enabled: true, voice: "custom-voice", player: { command: "custom-player", args: ["--flag"] },
  });
  assert.deepEqual(parseSettings('{"enabled":true,"STEPFUN_API_KEY":"secret","apiKey":"secret"}'), { ...DEFAULT_SETTINGS, enabled: true });
});

test("legacy default MP3 player args migrate to the PCM default", () => {
  const legacy = { command: "ffplay", args: ["-nodisp", "-autoexit", "-loglevel", "error", "-i", "pipe:0"] };
  assert.deepEqual(parseSettings(JSON.stringify({ player: legacy })).player, DEFAULT_PLAYER);
  const custom = { command: "ffplay", args: ["-nodisp", "-i", "pipe:0"] };
  assert.deepEqual(parseSettings(JSON.stringify({ player: custom })).player, custom);
});

test("settings writes are serialized, atomic, mode 0600, and contain no key field", async () => {
  const dir = await tempDir("settings-");
  try {
    const store = createSettingsStore(dir);
    assert.deepEqual(await store.start(), DEFAULT_SETTINGS);
    await Promise.all([
      store.setEnabled(true),
      store.setVoice("custom-voice"),
      store.setEnabled(false),
      store.setVoice("final-voice"),
    ]);
    const file = join(dir, "stepcode-tts.json");
    const text = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    assert.deepEqual(parsed, { enabled: false, voice: "final-voice", player: DEFAULT_PLAYER });
    assert.equal(text.toLowerCase().includes("apikey"), false);
    assert.equal(text.toLowerCase().includes("stepfun_api_key"), false);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
    await writeFile(file, '{"enabled":true,"voice":"persistent","apiKey":"must-not-survive"}');
    await store.setVoice("next");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { enabled: true, voice: "next", player: DEFAULT_PLAYER });
  } finally { await cleanup(dir); }
});
