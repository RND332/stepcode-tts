import type { ExtensionAPI, ExtensionContext } from "@step-harness/coding-agent";
import { resolveSpeechAuth } from "./auth.ts";
import { executeTtsCommand } from "./commands.ts";
import { createController } from "./controller.ts";
import { createTtsHostModule } from "./host.ts";
import { appendSkipTtsInstruction } from "./instruction.ts";
import { MESSAGES } from "./messages.ts";

export function registerStepCodeTts(pi: ExtensionAPI): void {
  const { settings, host } = createTtsHostModule();
  const controller = createController({
    settings,
    resolveAuth: (ctx) => resolveSpeechAuth(ctx),
    onTranscript: host.updateTranscript,
    onClearTranscript: host.clearTranscript,
    onView: host.render,
    onNotify: host.notify,
  });
  pi.registerMarkdownTransformer(host.transformMarkdown);
  const wrap = (action: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) => (event: unknown, ctx: ExtensionContext) => {
    host.attach(ctx);
    try {
      const result = action(event, ctx);
      if (result) return result.catch(() => { host.notify(MESSAGES.eventFailure, "error"); });
    } catch { host.notify(MESSAGES.eventFailure, "error"); }
  };

  pi.registerCommand("tts", {
    description: MESSAGES.commandDescription,
    handler: async (args, ctx) => {
      host.attach(ctx);
      await executeTtsCommand(args, ctx, {
        controller,
        ui: host.commandUi(ctx),
      });
    },
  });

  pi.on("session_start", wrap((_event, ctx) => controller.startSession(ctx)));
  pi.on("before_agent_start", (event, ctx) => ({
    systemPrompt: appendSkipTtsInstruction(event.systemPrompt, ctx.mode === "tui" && settings.snapshot().enabled),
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
  pi.on("session_tree", wrap(() => { controller.invalidate(); }));
  pi.on("session_compact", wrap(() => { controller.invalidate(); }));
  pi.on("session_shutdown", wrap(async () => { await controller.shutdown(); host.clearHighlighter(); }));
}
