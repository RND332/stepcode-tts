import type { ExtensionContext, MarkdownTransformerContext, Theme } from "@step-harness/coding-agent";
import type { CommandUi, NoticeType } from "./commands.ts";
import { footer } from "./messages.ts";
import type { StatusView, TranscriptView } from "./types.ts";
import { createSpeechHighlighter, SPEECH_MARKER } from "./widget.ts";

export interface HostAdapter {
  attach(ctx: ExtensionContext): void;
  transformMarkdown(markdown: string, context: MarkdownTransformerContext): string;
  updateTranscript(view: TranscriptView): void;
  clearHighlighter(): void;
  clearTranscript(): void;
  render(view: StatusView): void;
  notify(message: string, type?: NoticeType): void;
  commandUi(ctx: ExtensionContext): CommandUi;
}

export function createHostAdapter(): HostAdapter {
  let currentContext: ExtensionContext | undefined;
  const highlighter = createSpeechHighlighter();
  const patchedThemes = new WeakSet<Theme>();
  let attachedTheme: Theme | undefined;
  let attachedContext: ExtensionContext | undefined;
  let lastTranscriptView: TranscriptView | undefined;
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
      if (attachedTheme !== theme || attachedContext !== ctx) {
        ctx.ui.setTheme(theme);
        attachedTheme = theme;
        attachedContext = ctx;
      }
    } catch {}
  };
  const attach = (ctx: ExtensionContext): void => {
    currentContext = ctx;
    highlighter.attach(ctx.ui);
    refreshTheme(ctx);
  };
  const clearHighlighter = (): void => {
    highlighter.clear();
    lastTranscriptView = undefined;
  };

  return {
    attach,
    clearHighlighter,
    transformMarkdown: (markdown, context) => {
      if (context.messageType !== "assistant") return markdown.replace(/<\/?skiptts>/g, "");
      return highlighter.transform(markdown, context);
    },
    updateTranscript(view) {
      highlighter.update(view);
      const previous = lastTranscriptView;
      lastTranscriptView = view;
      if (previous
        && previous.entryId === view.entryId
        && previous.messageId === view.messageId
        && previous.text === view.text
        && previous.spokenEnd === view.spokenEnd
        && previous.state === view.state) return;
      attachedContext = undefined;
      if (currentContext) refreshTheme(currentContext);
    },
    clearTranscript() {
      clearHighlighter();
    },
    render(view) {
      try { currentContext?.ui.setStatus("tts", footer(view)); } catch {}
    },
    notify(message, type = "info") {
      try { currentContext?.ui.notify(message, type); } catch {}
    },
    commandUi(ctx) {
      return {
        notify: (message, type) => ctx.ui.notify(message, type),
        select: (title, options) => ctx.ui.select(title, [...options]),
        confirm: (title, message) => ctx.ui.confirm(title, message),
        input: (title, placeholder) => ctx.ui.input(title, placeholder),
      };
    },
  };
}
