import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { SpawnOptions } from "node:child_process";
import { playPcmStream, type PlayerChild, type SpawnPlayer } from "../src/player.ts";
import { DEFAULT_PLAYER } from "../src/settings.ts";
import { deferred } from "./helpers.ts";

class FakeChild extends EventEmitter implements PlayerChild {
  readonly signals: NodeJS.Signals[] = [];
  readonly stdin = new Writable({ write: (_chunk, _encoding, callback) => { callback(); } });
  kill(signal?: NodeJS.Signals): boolean {
    if (signal) this.signals.push(signal);
    return true;
  }
  close(code: number | null, signal: NodeJS.Signals | null = null): void { this.emit("close", code, signal); }
}

function fixture(child: FakeChild): SpawnPlayer {
  return (_command, _args, _options: SpawnOptions) => child;
}

test("PCM stream early successful child exit fails and closes the producer", { timeout: 1000 }, async () => {
  const child = new FakeChild();
  let producerClosed = false;
  let sourceAborted = false;
  const controller = new AbortController();
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    try {
      await new Promise<void>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => { sourceAborted = true; reject(new Error("cancelled")); }, { once: true });
      });
      yield new Uint8Array([1]);
    } finally {
      producerClosed = true;
    }
  })();
  const pending = playPcmStream({ chunks, config: DEFAULT_PLAYER, spawnImpl: fixture(child), onCloseProducer: () => controller.abort() });
  child.close(0);
  assert.deepEqual(await pending, { kind: "error", code: "player_exit" });
  assert.equal(sourceAborted, true);
  assert.equal(producerClosed, true);
});

test("PCM stream source failure waits for child close before rejecting", { timeout: 1000 }, async () => {
  const child = new FakeChild();
  const failure = new Error("source failed");
  const producerClosed = deferred<void>();
  const pending = playPcmStream({
    chunks: (async function* (): AsyncGenerator<Uint8Array> { throw failure; })(),
    config: DEFAULT_PLAYER,
    spawnImpl: fixture(child),
    killGraceMs: 1000,
    onCloseProducer: () => producerClosed.resolve(),
  });
  let rejected = false;
  void pending.catch(() => { rejected = true; });
  await producerClosed.promise;
  await Promise.resolve();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(rejected, false);
  child.close(null, "SIGTERM");
  await assert.rejects(pending, failure);
});

test("PCM stream source failure escalates termination and rejects after close", { timeout: 1000 }, async () => {
  const child = new FakeChild();
  const failure = new Error("source failed");
  const producerClosed = deferred<void>();
  const pending = playPcmStream({
    chunks: (async function* (): AsyncGenerator<Uint8Array> { throw failure; })(),
    config: DEFAULT_PLAYER,
    spawnImpl: fixture(child),
    killGraceMs: 5,
    onCloseProducer: () => producerClosed.resolve(),
  });
  let rejected = false;
  void pending.catch(() => { rejected = true; });
  await producerClosed.promise;
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(rejected, false);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(pending, failure);
});
