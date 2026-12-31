import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlayerConfig, Settings } from "./types.ts";
import { DEFAULT_VOICE } from "./voices.ts";

export const DEFAULT_PLAYER: PlayerConfig = {
  command: "ffplay",
  args: ["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", "24000", "-ch_layout", "mono", "-i", "pipe:0"],
};

const LEGACY_DEFAULT_PLAYER_ARGS = ["-nodisp", "-autoexit", "-loglevel", "error", "-i", "pipe:0"];

export const DEFAULT_SETTINGS: Settings = {
  enabled: false,
  voice: DEFAULT_VOICE,
  player: DEFAULT_PLAYER,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validVoice(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function parsePlayer(value: unknown): PlayerConfig {
  if (!isRecord(value)) return DEFAULT_PLAYER;
  const command = validVoice(value.command) ? value.command.trim() : DEFAULT_PLAYER.command;
  const args = Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string" && !arg.includes("\0"))
    ? value.args.filter((arg): arg is string => typeof arg === "string")
    : DEFAULT_PLAYER.args;
  if (command === DEFAULT_PLAYER.command && args.length === LEGACY_DEFAULT_PLAYER_ARGS.length && args.every((arg, index) => arg === LEGACY_DEFAULT_PLAYER_ARGS[index])) {
    return DEFAULT_PLAYER;
  }
  return { command, args };
}

export function parseSettings(text: string): Settings {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return DEFAULT_SETTINGS; }
  if (!isRecord(value)) return DEFAULT_SETTINGS;
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : false,
    voice: validVoice(value.voice) ? value.voice.trim() : DEFAULT_VOICE,
    player: parsePlayer(value.player),
  };
}

export interface SettingsStore {
  start(): Promise<Settings>;
  refresh(): Promise<Settings>;
  snapshot(): Settings;
  setEnabled(enabled: boolean): Promise<Settings>;
  setVoice(voice: string): Promise<Settings>;
}

export function createSettingsStore(agentDir: string): SettingsStore {
  const file = join(agentDir, "stepcode-tts.json");
  let current: Settings = DEFAULT_SETTINGS;
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };
  const load = async (): Promise<Settings> => {
    let next = DEFAULT_SETTINGS;
    try { next = parseSettings(await readFile(file, "utf8")); } catch {}
    current = next;
    return current;
  };
  const save = async (next: Settings): Promise<Settings> => {
    await mkdir(agentDir, { recursive: true });
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await chmod(temp, 0o600);
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    current = next;
    return current;
  };
  const mutate = (change: (settings: Settings) => Settings): Promise<Settings> => serialize(async () => save(change(await load())));
  return {
    start: () => serialize(load),
    refresh: () => serialize(load),
    snapshot: () => current,
    setEnabled: (enabled) => mutate((settings) => ({ ...settings, enabled })),
    setVoice: (voice) => validVoice(voice) ? mutate((settings) => ({ ...settings, voice: voice.trim() })) : Promise.resolve(current),
  };
}
