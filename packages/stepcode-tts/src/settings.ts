import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PlayerConfig, Settings, SettingsHealth } from "./types.ts";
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

function parsePlayer(value: unknown): PlayerConfig | undefined {
  if (!isRecord(value)) return undefined;
  if (!validVoice(value.command)) return undefined;
  const command = value.command.trim();
  const args = Array.isArray(value.args) && value.args.every((arg) => typeof arg === "string" && !arg.includes("\0"))
    ? value.args.filter((arg): arg is string => typeof arg === "string")
    : undefined;
  if (!args) return undefined;
  if (command === DEFAULT_PLAYER.command && args.length === LEGACY_DEFAULT_PLAYER_ARGS.length && args.every((arg, index) => arg === LEGACY_DEFAULT_PLAYER_ARGS[index])) {
    return DEFAULT_PLAYER;
  }
  return { command, args };
}

export interface SettingsInspection {
  readonly settings: Settings;
  readonly health: SettingsHealth;
}

export function inspectSettings(text: string | undefined): SettingsInspection {
  if (text === undefined) return { settings: DEFAULT_SETTINGS, health: { kind: "missing" } };
  if (text.trim().length === 0) return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "empty" } };
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "invalid_json" } }; }
  if (!isRecord(value)) return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "root" } };
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "enabled" } };
  }
  if (value.voice !== undefined && !validVoice(value.voice)) {
    return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "voice" } };
  }
  const player = value.player === undefined ? DEFAULT_PLAYER : parsePlayer(value.player);
  if (!player) return { settings: DEFAULT_SETTINGS, health: { kind: "malformed", detail: "player" } };
  return {
    settings: {
      enabled: typeof value.enabled === "boolean" ? value.enabled : false,
      voice: validVoice(value.voice) ? value.voice.trim() : DEFAULT_VOICE,
      player,
    },
    health: { kind: "ok" },
  };
}

export function parseSettings(text: string): Settings {
  return inspectSettings(text).settings;
}

export type SettingsStoreErrorCode = "settings_malformed" | "settings_unreadable" | "invalid_voice" | "save_failed";

export class SettingsStoreError extends Error {
  readonly code: SettingsStoreErrorCode;
  constructor(code: SettingsStoreErrorCode) {
    super("TTS settings operation failed.");
    this.name = "SettingsStoreError";
    this.code = code;
  }
}

export interface SettingsStore {
  readonly filePath: string;
  start(): Promise<Settings>;
  refresh(): Promise<Settings>;
  snapshot(): Settings;
  snapshotHealth(): SettingsHealth;
  setEnabled(enabled: boolean): Promise<Settings>;
  setVoice(voice: string): Promise<Settings>;
}

export function createSettingsStore(agentDir: string): SettingsStore {
  const file = join(agentDir, "stepcode-tts.json");
  let current: Settings = DEFAULT_SETTINGS;
  let health: SettingsHealth = { kind: "missing" };
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };
  const load = async (): Promise<Settings> => {
    let inspected: SettingsInspection;
    try {
      inspected = inspectSettings(await readFile(file, "utf8"));
    } catch (error) {
      const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
      inspected = code === "ENOENT"
        ? { settings: DEFAULT_SETTINGS, health: { kind: "missing" } }
        : { settings: DEFAULT_SETTINGS, health: { kind: "unreadable" } };
    }
    current = inspected.settings;
    health = inspected.health;
    return current;
  };
  const save = async (next: Settings): Promise<Settings> => {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(agentDir, { recursive: true });
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await chmod(temp, 0o600);
      await rename(temp, file);
      current = next;
      health = { kind: "ok" };
      return current;
    } catch {
      throw new SettingsStoreError("save_failed");
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  };
  const mutate = (change: (settings: Settings) => Settings): Promise<Settings> => serialize(async () => {
    const settings = await load();
    if (health.kind === "malformed") throw new SettingsStoreError("settings_malformed");
    if (health.kind === "unreadable") throw new SettingsStoreError("settings_unreadable");
    return save(change(settings));
  });
  return {
    filePath: file,
    start: () => serialize(load),
    refresh: () => serialize(load),
    snapshot: () => current,
    snapshotHealth: () => health,
    setEnabled: (enabled) => mutate((settings) => ({ ...settings, enabled })),
    setVoice: (voice) => {
      if (!validVoice(voice)) return Promise.reject(new SettingsStoreError("invalid_voice"));
      return mutate((settings) => ({ ...settings, voice: voice.trim() }));
    },
  };
}
