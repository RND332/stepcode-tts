import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { SpawnOptions } from "node:child_process";
import { playAudio, playPcmStream, type PlayerChild, type SpawnPlayer } from "../src/player.ts";
import { DEFAULT_PLAYER } from "../src/settings.ts";

class FakeChild extends EventEmitter implements PlayerChild {
  readonly chunks: Buffer[] = [];
  readonly signals: NodeJS.Signals[] = [];
  readonly stdin = new Writable({ write: (chunk, _encoding, callback) => { this.chunks.push(Buffer.from(chunk)); callback(); } });
  kill(signal?: NodeJS.Signals): boolean {
    if (signal) this.signals.push(signal);
    return true;
  }
  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("close", code, signal);
  }
}

function fixture(child: FakeChild, env: Record<string, string | undefined> = { STEPFUN_API_KEY: "private-key", STEP_API_KEY: "private-step-key", KEEP: "yes" }) {
  const calls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
  const spawnImpl: SpawnPlayer = (command, args, options) => { calls.push({ command, args, options }); return child; };
  return { child, calls, spawnImpl, env };
}

test("player spawns without a shell, pipes bytes, uses default args, and scrubs the key", async () => {
  const { child, calls, spawnImpl, env } = fixture(new FakeChild());
  const bytes = new Uint8Array([73, 68, 51, 9, 8]);
  const pending = playAudio({ bytes, config: DEFAULT_PLAYER, spawnImpl, env });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, "ffplay");
  assert.deepEqual(calls[0]?.args, ["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ch_layout", "mono", "-i", "pipe:0"]);
  assert.equal(calls[0]?.options.shell, false);
  assert.deepEqual(calls[0]?.options.stdio, ["pipe", "ignore", "ignore"]);
  assert.equal(calls[0]?.options.env?.STEPFUN_API_KEY, undefined);
  assert.equal(calls[0]?.options.env?.STEP_API_KEY, undefined);
  assert.equal(calls[0]?.options.env?.KEEP, "yes");
  child.close(0);
  assert.deepEqual(await pending, { kind: "played" });
  assert.deepEqual(Buffer.concat(child.chunks), Buffer.from(bytes));
});

test("player honors custom command and args", async () => {
  const { child, calls, spawnImpl } = fixture(new FakeChild());
  const pending = playAudio({ bytes: new Uint8Array([1]), config: { command: "custom-player", args: ["--stdin"] }, spawnImpl });
  assert.equal(calls[0]?.command, "custom-player");
  assert.deepEqual(calls[0]?.args, ["--stdin"]);
  child.close(0);
  await pending;
});

test("player maps ENOENT and nonzero exits and settles once", async () => {
  const missing = new FakeChild();
  const missingFixture = fixture(missing);
  const missingPending = playAudio({ bytes: new Uint8Array([1]), config: DEFAULT_PLAYER, spawnImpl: missingFixture.spawnImpl });
  missing.emit("error", Object.assign(new Error("private path"), { code: "ENOENT" }));
  assert.deepEqual(await missingPending, { kind: "error", code: "player_missing" });

  const failed = new FakeChild();
  const failedFixture = fixture(failed);
  const failedPending = playAudio({ bytes: new Uint8Array([1]), config: DEFAULT_PLAYER, spawnImpl: failedFixture.spawnImpl });
  failed.close(7);
  failed.close(0);
  assert.deepEqual(await failedPending, { kind: "error", code: "player_exit" });
});

test("player abort sends SIGTERM then SIGKILL and reports cancellation", async () => {
  const { child, spawnImpl } = fixture(new FakeChild());
  const controller = new AbortController();
  const pending = playAudio({ bytes: new Uint8Array([1]), config: DEFAULT_PLAYER, spawnImpl, signal: controller.signal, killGraceMs: 5 });
  controller.abort();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGTERM");
  child.close(0);
  assert.deepEqual(await pending, { kind: "cancelled" });
});

test("player does not spawn when already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  const spawnImpl: SpawnPlayer = () => { spawned = true; return new FakeChild(); };
  assert.deepEqual(await playAudio({ bytes: new Uint8Array([1]), config: DEFAULT_PLAYER, spawnImpl, signal: controller.signal }), { kind: "cancelled" });
  assert.equal(spawned, false);
});

async function* bytesChunks(...chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

test("PCM stream writes chunks in order, reports progress, and scrubs credentials", async () => {
  const { child, calls, spawnImpl, env } = fixture(new FakeChild());
  let now = 0;
  const progress: { playedMs: number; bufferedMs: number }[] = [];
  const pending = playPcmStream({
    chunks: bytesChunks(new Uint8Array([1, 2]), new Uint8Array([3, 4])),
    config: DEFAULT_PLAYER,
    spawnImpl,
    env,
    clock: { now: () => now },
    progressIntervalMs: 1,
    onProgress: (value) => progress.push(value),
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  now = 1;
  child.close(0);
  assert.deepEqual(await pending, { kind: "played" });
  assert.deepEqual(Buffer.concat(child.chunks), Buffer.from([1, 2, 3, 4]));
  assert.equal(calls[0]?.options.env?.STEPFUN_API_KEY, undefined);
  assert.equal(calls[0]?.options.env?.STEP_API_KEY, undefined);
  assert.ok(progress.some((value) => value.bufferedMs > 0));
  assert.equal(progress.at(-1)?.bufferedMs, 4 / 48000 * 1000);
});

test("PCM stream abort terminates the child and reports cancellation", async () => {
  const { child, spawnImpl } = fixture(new FakeChild());
  const controller = new AbortController();
  const pending = playPcmStream({
    chunks: bytesChunks(new Uint8Array([1, 2])),
    config: DEFAULT_PLAYER,
    spawnImpl,
    signal: controller.signal,
    killGraceMs: 5,
  });
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 15));
  child.close(null, "SIGTERM");
  assert.deepEqual(await pending, { kind: "cancelled" });
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});
