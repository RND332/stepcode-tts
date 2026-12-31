import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSettingsStore, DEFAULT_PLAYER, DEFAULT_SETTINGS, inspectSettings, parseSettings, SettingsStoreError } from "../src/settings.ts";
import { cleanup, tempDir } from "./helpers.ts";

test("settings inspection distinguishes valid, missing, and malformed input", () => {
  assert.deepEqual(DEFAULT_SETTINGS, { enabled: false, voice: "elegantgentle-female", player: DEFAULT_PLAYER });
  assert.deepEqual(inspectSettings(undefined), { settings: DEFAULT_SETTINGS, health: { kind: "missing" } });
  for (const text of ["", " ", "{", "null", "[]", '"enabled"']) {
    assert.deepEqual(inspectSettings(text).settings, DEFAULT_SETTINGS, text);
    assert.equal(inspectSettings(text).health.kind, "malformed", text);
  }
  for (const text of [
    '{"enabled":"true"}',
    '{"enabled":null}',
    '{"voice":""}',
    '{"voice":4}',
    '{"voice":"bad\\nvoice"}',
    '{"player":null}',
    '{"player":{"command":"","args":[]}}',
    '{"player":{"command":"ffplay","args":[1]}}',
    '{"player":{"command":"ffplay","args":["bad\\u0000arg"]}}',
  ]) {
    assert.deepEqual(inspectSettings(text).settings, DEFAULT_SETTINGS, text);
    assert.equal(inspectSettings(text).health.kind, "malformed", text);
  }
  assert.deepEqual(parseSettings('{"enabled":true,"voice":"custom-voice","player":{"command":"custom-player","args":["--flag"]}}'), {
    enabled: true, voice: "custom-voice", player: { command: "custom-player", args: ["--flag"] },
  });
  assert.deepEqual(parseSettings('{"enabled":true,"STEPFUN_API_KEY":"secret","apiKey":"secret"}'), { ...DEFAULT_SETTINGS, enabled: true });
  assert.deepEqual(inspectSettings('{"enabled":true}').health, { kind: "ok" });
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
    const file = join(dir, "stepcode-tts.json");
    const store = createSettingsStore(dir);
    assert.deepEqual(await store.start(), DEFAULT_SETTINGS);
    assert.deepEqual(store.snapshotHealth(), { kind: "missing" });
    assert.equal(store.filePath, file);
    await Promise.all([
      store.setEnabled(true),
      store.setVoice("custom-voice"),
      store.setEnabled(false),
      store.setVoice("final-voice"),
    ]);
    const text = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    assert.deepEqual(parsed, { enabled: false, voice: "final-voice", player: DEFAULT_PLAYER });
    assert.equal(text.toLowerCase().includes("apikey"), false);
    assert.equal(text.toLowerCase().includes("stepfun_api_key"), false);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(store.snapshotHealth(), { kind: "ok" });
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
    await writeFile(file, '{"enabled":true,"voice":"persistent","apiKey":"must-not-survive"}');
    await store.setVoice("next");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { enabled: true, voice: "next", player: DEFAULT_PLAYER });
  } finally { await cleanup(dir); }
});

test("malformed settings fail closed and mutations preserve the original bytes", async () => {
  const dir = await tempDir("settings-malformed-");
  try {
    const file = join(dir, "stepcode-tts.json");
    const original = '{"enabled":"true","voice":"keep-me"}\n';
    await writeFile(file, original);
    const store = createSettingsStore(dir);
    assert.deepEqual(await store.start(), DEFAULT_SETTINGS);
    assert.deepEqual(store.snapshotHealth(), { kind: "malformed", detail: "enabled" });
    await assert.rejects(store.setEnabled(true), (error: unknown) => error instanceof SettingsStoreError && error.code === "settings_malformed");
    await assert.rejects(store.setVoice("replacement"), (error: unknown) => error instanceof SettingsStoreError && error.code === "settings_malformed");
    assert.equal(await readFile(file, "utf8"), original);
  } finally { await cleanup(dir); }
});

test("unreadable settings fail closed and are never replaced", async () => {
  const dir = await tempDir("settings-unreadable-");
  try {
    const file = join(dir, "stepcode-tts.json");
    await mkdir(file);
    const store = createSettingsStore(dir);
    assert.deepEqual(await store.refresh(), DEFAULT_SETTINGS);
    assert.deepEqual(store.snapshotHealth(), { kind: "unreadable" });
    await assert.rejects(store.setEnabled(true), (error: unknown) => error instanceof SettingsStoreError && error.code === "settings_unreadable");
    assert.equal((await stat(file)).isDirectory(), true);
  } finally { await cleanup(dir); }
});

test("invalid voices are rejected before serialization", async () => {
  const dir = await tempDir("settings-voice-");
  try {
    const store = createSettingsStore(dir);
    await store.start();
    await assert.rejects(store.setVoice("bad\nvoice"), (error: unknown) => error instanceof SettingsStoreError && error.code === "invalid_voice");
    assert.deepEqual(store.snapshotHealth(), { kind: "missing" });
  } finally { await cleanup(dir); }
});
