import type { VoiceId } from "./types.ts";

export interface VoiceOption {
  readonly id: VoiceId;
  readonly label: string;
}

export const VOICES: readonly VoiceOption[] = [
  { id: "vibrant-youth", label: "Vibrant Youth" },
  { id: "lively-girl", label: "Lively Girl" },
  { id: "soft-spoken-gentleman", label: "Soft-spoken Gentleman" },
  { id: "magnetic-voiced-male", label: "Magnetic-voiced Male" },
  { id: "zixinnansheng", label: "Confident Male" },
  { id: "elegantgentle-female", label: "Elegant Gentle" },
  { id: "livelybreezy-female", label: "Lively Breezy" },
] as const;

export const DEFAULT_VOICE: VoiceId = "elegantgentle-female";
