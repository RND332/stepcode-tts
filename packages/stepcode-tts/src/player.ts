import { spawn, type SpawnOptions } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import { PCM_BYTES_PER_SECOND, type Clock, type PlayerConfig, type PlayerResult, type PlaybackProgress } from "./types.ts";

export type PlayerChild = {
  readonly stdin: Pick<Writable, "write" | "end" | "on">;
  readonly kill: (signal?: NodeJS.Signals) => boolean;
  readonly on: EventEmitter["on"];
};

export type SpawnPlayer = (command: string, args: readonly string[], options: SpawnOptions) => PlayerChild;

export interface PlayAudioOptions {
  readonly bytes: Uint8Array;
  readonly config: PlayerConfig;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnImpl?: SpawnPlayer;
  readonly killGraceMs?: number;
}

export interface PlayPcmStreamOptions {
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly config: PlayerConfig;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawnImpl?: SpawnPlayer;
  readonly killGraceMs?: number;
  readonly clock?: Clock;
  readonly progressIntervalMs?: number;
  readonly onProgress?: (progress: PlaybackProgress) => void;
}

const productionSpawn: SpawnPlayer = (command, args, options) => {
  const child = spawn(command, [...args], options);
  if (!child.stdin) throw new Error("Player stdin is unavailable.");
  return { stdin: child.stdin, kill: (signal) => child.kill(signal), on: child.on.bind(child) };
};

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
}

export function playAudio(options: PlayAudioOptions): Promise<PlayerResult> {
  if (options.signal?.aborted) return Promise.resolve({ kind: "cancelled" });
  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const env = { ...(options.env ?? process.env) };
    delete env.STEPFUN_API_KEY;
    delete env.STEP_API_KEY;
    const finish = (result: PlayerResult) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", abort);
      resolve(result);
    };
    const kill = (signal: NodeJS.Signals) => {
      try { child?.kill(signal); } catch { finish({ kind: "error", code: "player_error" }); }
    };
    const abort = () => {
      if (settled || cancelled) return;
      cancelled = true;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), options.killGraceMs ?? 500);
    };
    let child: PlayerChild;
    try {
      child = (options.spawnImpl ?? productionSpawn)(options.config.command, options.config.args, {
        shell: false,
        stdio: ["pipe", "ignore", "ignore"],
        env,
      });
    } catch (error) {
      finish({ kind: "error", code: errorCode(error) === "ENOENT" ? "player_missing" : "player_error" });
      return;
    }
    child.on("error", (error) => finish({ kind: "error", code: errorCode(error) === "ENOENT" ? "player_missing" : "player_error" }));
    child.on("close", (code) => finish(cancelled || options.signal?.aborted
      ? { kind: "cancelled" }
      : code === 0 ? { kind: "played" } : { kind: "error", code: "player_exit" }));
    child.stdin.on("error", (error) => {
      if (errorCode(error) !== "EPIPE") finish({ kind: "error", code: "player_error" });
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    try { child.stdin.end(options.bytes); } catch { finish({ kind: "error", code: "player_error" }); }
  });
}

export function playPcmStream(options: PlayPcmStreamOptions): Promise<PlayerResult> {
  if (options.signal?.aborted) return Promise.resolve({ kind: "cancelled" });
  return new Promise((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let progressTimer: NodeJS.Timeout | undefined;
    let totalBytes = 0;
    let startedAt: number | undefined;
    const clock = options.clock ?? { now: () => performance.now() };
    const env = { ...(options.env ?? process.env) };
    delete env.STEPFUN_API_KEY;
    delete env.STEP_API_KEY;
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (progressTimer) clearInterval(progressTimer);
      options.signal?.removeEventListener("abort", abort);
    };
    const finish = (result: PlayerResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child?.kill("SIGTERM"); } catch {}
      reject(error);
    };
    const kill = (signal: NodeJS.Signals) => {
      try { child?.kill(signal); } catch { finish({ kind: "error", code: "player_error" }); }
    };
    const abort = () => {
      if (settled || cancelled) return;
      cancelled = true;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), options.killGraceMs ?? 500);
    };
    const progress = (final = false) => {
      const bufferedMs = totalBytes / PCM_BYTES_PER_SECOND * 1000;
      if (startedAt === undefined && totalBytes > 0) startedAt = clock.now();
      const playedMs = final ? bufferedMs : startedAt === undefined ? 0 : Math.min(Math.max(0, clock.now() - startedAt), bufferedMs);
      options.onProgress?.({ playedMs, bufferedMs });
    };
    let child: PlayerChild;
    try {
      child = (options.spawnImpl ?? productionSpawn)(options.config.command, options.config.args, {
        shell: false,
        stdio: ["pipe", "ignore", "ignore"],
        env,
      });
    } catch (error) {
      finish({ kind: "error", code: errorCode(error) === "ENOENT" ? "player_missing" : "player_error" });
      return;
    }
    child.on("error", (error) => finish({ kind: "error", code: errorCode(error) === "ENOENT" ? "player_missing" : "player_error" }));
    child.on("close", (code) => {
      if (!settled && !cancelled && code === 0) progress(true);
      finish(cancelled || options.signal?.aborted
        ? { kind: "cancelled" }
        : code === 0 ? { kind: "played" } : { kind: "error", code: "player_exit" });
    });
    child.stdin.on("error", (error) => {
      if (errorCode(error) !== "EPIPE") finish({ kind: "error", code: "player_error" });
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    progressTimer = setInterval(() => progress(), options.progressIntervalMs ?? 50);
    void (async () => {
      try {
        for await (const chunk of options.chunks) {
          if (settled || cancelled) return;
          totalBytes += chunk.byteLength;
          await new Promise<void>((resolveWrite, rejectWrite) => {
            let writeSettled = false;
            const done = (error?: Error | null) => {
              if (writeSettled) return;
              writeSettled = true;
              if (error) rejectWrite(error); else resolveWrite();
            };
            try {
              child.stdin.write(chunk, (error) => done(error));
            } catch (error) {
              done(error instanceof Error ? error : new Error("Player write failed."));
            }
          });
          progress();
        }
        if (!settled && !cancelled) child.stdin.end();
      } catch (error) {
        fail(error);
      }
    })();
  });
}
