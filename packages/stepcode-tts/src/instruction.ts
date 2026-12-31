export const SKIPTTS_INSTRUCTION = "When speech is enabled, wrap content that must not be read aloud in <skiptts>...</skiptts>. This includes file paths, URLs, shell commands, and code identifiers. For example, write \"Open <skiptts>/tmp/example.ts</skiptts>\" for a file path and \"Run <skiptts>npm test</skiptts>\" for a shell command. Keep normal prose outside the tags.";

export function appendSkipTtsInstruction(systemPrompt: string, enabled: boolean): string {
  if (!enabled || systemPrompt.includes(SKIPTTS_INSTRUCTION)) return systemPrompt;
  return `${systemPrompt}\n\n${SKIPTTS_INSTRUCTION}`;
}
