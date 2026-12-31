import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BranchEntry, ControllerContext } from "../src/types.ts";

const tempRoot = new URL("../.test-tmp/", import.meta.url).pathname;

export async function tempDir(prefix = "case-"): Promise<string> {
  await mkdir(tempRoot, { recursive: true });
  return mkdtemp(join(tempRoot, prefix));
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export async function waitFor(predicate: () => boolean, message = "condition"): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${message}`);
}

export function assistant(text = "Hello from the assistant.", extra: Record<string, unknown> = {}) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra };
}

export function fakeHost(initial: readonly BranchEntry[] = []) {
  const state = { mode: "tui", idle: true, branch: [...initial] };
  const manager = { getBranch: () => state.branch };
  const ctx: ControllerContext = { mode: state.mode, hasUI: true, isIdle: () => state.idle, sessionManager: manager };
  return {
    ctx,
    state,
    manager,
    append(entry: BranchEntry) { state.branch.push(entry); return entry; },
    persist(message: unknown, id = `entry-${state.branch.length}`) {
      return this.append({ id, type: "message", message });
    },
  };
}

export function audioResponse(bytes = new Uint8Array([73, 68, 51, 1, 2, 3]), contentType = "audio/mpeg"): Response {
  return new Response(bytes, { status: 200, headers: { "content-type": contentType } });
}
