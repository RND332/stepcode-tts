import { getAgentDir } from "@step-harness/coding-agent";
import type { ExtensionAPI, ExtensionContext, Theme } from "@step-harness/coding-agent";
import { resolveSpeechAuth } from "./auth.ts";
import { executeTtsCommand } from "./commands.ts";
import { createController } from "./controller.ts";
import { appendSkipTtsInstruction } from "./instruction.ts";
import { footer, MESSAGES } from "./messages.ts";
import { createSettingsStore } from "./settings.ts";
import type { StatusView, TranscriptView } from "./types.ts";
import { createSpeechHighlighter, SPEECH_MARKER } from "./widget.ts";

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
  const render = (view: StatusView) => {
    try { currentContext?.ui.setStatus("tts", footer(view)); } catch {}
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
      if (result) return result.catch(() => { notify(MESSAGES.eventFailure, "error"); });
    } catch { notify(MESSAGES.eventFailure, "error"); }
  };

  pi.registerCommand("tts", {
    description: MESSAGES.commandDescription,
    handler: async (args, ctx) => {
      currentContext = ctx;
      highlighter.attach(ctx.ui);
      refreshTheme(ctx);
      await executeTtsCommand(args, ctx, {
        controller,
        ui: {
          notify: (message, type) => ctx.ui.notify(message, type),
          select: (title, options) => ctx.ui.select(title, [...options]),
          confirm: (title, message) => ctx.ui.confirm(title, message),
          input: (title, placeholder) => ctx.ui.input(title, placeholder),
        },
      });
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
  pi.on("input", wrap(() => { controller.stop("input"); }));
  for (const event of ["session_before_switch", "session_before_fork", "session_before_tree", "session_tree", "session_before_compact", "session_compact", "session_compact_failed"] as const) {
    pi.on(event, wrap(() => { controller.invalidate(); }));
  }
  pi.on("session_shutdown", wrap(async () => { await controller.shutdown(); highlighter.clear(); }));
}
