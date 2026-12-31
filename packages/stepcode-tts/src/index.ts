import { getAgentDir } from "@step-harness/coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme } from "@step-harness/coding-agent";
import { resolveSpeechAuth } from "./auth.ts";
import { createController } from "./controller.ts";
import { appendSkipTtsInstruction } from "./instruction.ts";
import { createSettingsStore } from "./settings.ts";
import type { TranscriptView } from "./types.ts";
import { VOICES } from "./voices.ts";
import { createSpeechHighlighter, SPEECH_MARKER } from "./widget.ts";

const HELP = "/tts status | on | off | stop | test [phrase] | voice [id] | help";

export default function stepCodeTts(pi: ExtensionAPI): void {
  const settings = createSettingsStore(getAgentDir());
  let currentContext: ExtensionContext | undefined;
  const highlighter = createSpeechHighlighter();
  const patchedThemes = new WeakSet<Theme>();
  const refreshTheme = (ctx: ExtensionContext): void => {
    try {
      const name = ctx.ui.theme.name;
      if (typeof name !== "string") return;
      const theme = ctx.ui.getTheme(name);
      if (!theme) return;
      if (!patchedThemes.has(theme)) {
        const original = theme.fg.bind(theme);
        theme.fg = (color, text) => color === "mdCode" && text.includes(SPEECH_MARKER)
          ? `\u200b${original("success", text.replaceAll(SPEECH_MARKER, ""))}`
          : original(color, text);
        patchedThemes.add(theme);
      }
      ctx.ui.setTheme(theme);
    } catch {}
  };
  const updateTranscript = (view: TranscriptView) => {
    highlighter.update(view);
    if (currentContext) refreshTheme(currentContext);
  };
  const clearTranscript = () => {
    highlighter.clear();
    if (currentContext) refreshTheme(currentContext);
  };
  const render = (view: { footer: string }) => {
    try { currentContext?.ui.setStatus("tts", view.footer); } catch {}
  };
  const notify = (message: string, type: "info" | "warning" | "error" = "info") => {
    try { currentContext?.ui.notify(message, type); } catch {}
  };
  const controller = createController({
    settings,
    resolveAuth: (ctx) => resolveSpeechAuth(ctx),
    onTranscript: updateTranscript,
    onClearTranscript: clearTranscript,
    onView: render,
    onNotify: notify,
  });
  pi.registerMarkdownTransformer((markdown, { messageType }) => messageType === "assistant" ? highlighter.transform(markdown) : markdown);
  const wrap = (action: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) => (event: unknown, ctx: ExtensionContext) => {
    currentContext = ctx;
    highlighter.attach(ctx.ui);
    refreshTheme(ctx);
    try {
      const result = action(event, ctx);
      if (result) return result.catch(() => undefined);
    } catch {}
  };

  pi.registerCommand("tts", {
    description: "Control Step Code text-to-speech",
    handler: async (args, ctx) => {
      currentContext = ctx;
      highlighter.attach(ctx.ui);
      refreshTheme(ctx);
      try {
        const input = args.trim();
        const space = input.search(/\s/u);
        const command = (space < 0 ? input : input.slice(0, space)).toLowerCase();
        const rest = space < 0 ? "" : input.slice(space).trim();
        if (!command || command === "status") {
          const status = await controller.status(ctx);
          ctx.ui.notify(`${status.message} Authentication ${status.auth}.`, "info");
        } else if (command === "on") {
          await controller.setEnabled(true);
          ctx.ui.notify("Auto-speech enabled.", "info");
        } else if (command === "off") {
          await controller.setEnabled(false);
          ctx.ui.notify("Auto-speech disabled.", "info");
        } else if (command === "stop") {
          controller.stop();
          ctx.ui.notify("Speech stopped.", "info");
        } else if (command === "test") {
          controller.test(rest || "Step Code speech test.", ctx);
          ctx.ui.notify("Speech test started.", "info");
        } else if (command === "voice") {
          let voice = rest;
          if (!voice) {
            if (!ctx.hasUI) {
              ctx.ui.notify("Voice picker unavailable.", "warning");
              return;
            }
            const options = VOICES.map((entry) => `${entry.label} (${entry.id})`);
            const choice = await ctx.ui.select("Select a StepAudio 3 voice", options);
            if (choice === undefined) return;
            voice = VOICES.find((entry) => `${entry.label} (${entry.id})` === choice)?.id ?? "";
          }
          if (!voice || voice.length > 256 || /[\u0000-\u001f\u007f]/u.test(voice)) {
            ctx.ui.notify("Voice identifier is invalid.", "warning");
            return;
          }
          await controller.setVoice(voice);
          ctx.ui.notify("Voice updated.", "info");
        } else if (command === "help") {
          ctx.ui.notify(HELP, "info");
        } else {
          ctx.ui.notify("Unknown TTS command. /tts help", "warning");
        }
      } catch {
        try { ctx.ui.notify("TTS command failed.", "error"); } catch {}
      }
    },
  });

  pi.on("session_start", wrap((_event, ctx) => controller.startSession(ctx)));
  pi.on("before_agent_start", (event) => ({
    systemPrompt: appendSkipTtsInstruction(event.systemPrompt, settings.snapshot().enabled),
  }));
  pi.on("agent_start", wrap((_event, ctx) => { controller.startRun(ctx); }));
  pi.on("message_start", wrap((event, ctx) => controller.messageStart(event, ctx)));
  pi.on("message_update", wrap((event, ctx) => controller.messageUpdate(event, ctx)));
  pi.on("message_end", wrap((event, ctx) => controller.messageEnd(event, ctx)));
  pi.on("agent_settled", wrap((event, ctx) => {
    const settled = event !== null && typeof event === "object" ? event : {};
    controller.settled({ failure: "failure" in settled ? settled.failure : undefined, aborted: "aborted" in settled && settled.aborted === true }, ctx);
  }));
  pi.on("input", wrap(() => { controller.stop(); }));
  for (const event of ["session_before_switch", "session_before_fork", "session_before_tree", "session_tree", "session_before_compact", "session_compact", "session_compact_failed"] as const) {
    pi.on(event, wrap(() => { controller.invalidate(); }));
  }
  pi.on("session_shutdown", wrap(async () => { await controller.shutdown(); highlighter.clear(); }));
}
