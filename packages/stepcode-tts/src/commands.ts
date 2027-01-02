import {
  enableMessage,
  failureMessage,
  failureType,
  formatStatus,
  HELP,
  MESSAGES,
  readinessWarning,
  settingsFailureMessage,
  settingsMenuChoices,
  stopMessage,
  voiceChoices,
  voiceMessage,
} from "./messages.ts";
import type { CommandFailureCode, CommandResult, ControllerContext, EnableResult, StatusView, StopResult, TestResult, VoiceResult } from "./types.ts";

export type NoticeType = "info" | "warning" | "error";

export interface CommandUi {
  notify(message: string, type: NoticeType): void | Promise<void>;
  select(title: string, options: readonly string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
}

export interface CommandController {
  status(ctx: ControllerContext): Promise<StatusView>;
  setEnabled(enabled: boolean): Promise<CommandResult<EnableResult>>;
  setVoice(voice: string): Promise<CommandResult<VoiceResult>>;
  test(phrase: string, ctx: ControllerContext): CommandResult<TestResult>;
  stop(reason?: "user" | "preview"): StopResult;
}

interface CommandDependencies {
  readonly controller: CommandController;
  readonly ui: CommandUi;
}

function parse(input: string): { readonly command: string; readonly rest: string } {
  const trimmed = input.trim();
  const space = trimmed.search(/\s/u);
  return {
    command: (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase(),
    rest: space < 0 ? "" : trimmed.slice(space).trim(),
  };
}

function isSettingsFailure(code: CommandFailureCode): code is "settings_malformed" | "settings_unreadable" | "save_failed" {
  return code === "settings_malformed" || code === "settings_unreadable" || code === "save_failed";
}

export async function executeTtsCommand(args: string, ctx: ControllerContext, dependencies: CommandDependencies): Promise<void> {
  const { controller, ui } = dependencies;
  const notifyFailure = async (code: CommandFailureCode): Promise<void> => {
    if (isSettingsFailure(code)) {
      const status = await controller.status(ctx);
      await ui.notify(settingsFailureMessage(code, status.settingsPath), failureType(code));
    } else {
      await ui.notify(failureMessage(code), failureType(code));
    }
  };
  const setEnabled = async (enabled: boolean): Promise<void> => {
    const result = await controller.setEnabled(enabled);
    if (!result.ok) {
      await notifyFailure(result.code);
      return;
    }
    await ui.notify(enableMessage(result.value), "info");
    if (enabled) {
      const warning = readinessWarning(await controller.status(ctx));
      if (warning) await ui.notify(warning, "warning");
    }
  };
  const chooseVoice = async (current: string): Promise<void> => {
    if (ctx.mode !== "tui" || ctx.hasUI !== true) {
      await ui.notify(MESSAGES.voicePickerUnavailable, "warning");
      return;
    }
    const choices = voiceChoices(current);
    const selected = await ui.select(MESSAGES.voiceTitle, choices.map((entry) => entry.label));
    if (selected === undefined) return;
    const choice = choices.find((entry) => entry.label === selected)?.choice;
    if (!choice) return;
    let voice = choice.kind === "voice" ? choice.id : undefined;
    if (choice.kind === "custom") {
      const entered = await ui.input(MESSAGES.customVoiceTitle, MESSAGES.customVoicePlaceholder);
      if (entered === undefined) return;
      voice = entered.trim();
    }
    if (voice === undefined) return;
    const result = await controller.setVoice(voice);
    if (!result.ok) await notifyFailure(result.code);
    else await ui.notify(voiceMessage(result.value), "info");
  };
  const preview = async (phrase: string): Promise<void> => {
    let result = controller.test(phrase, ctx);
    if (!result.ok && result.code === "busy") {
      if (ctx.hasUI !== true) {
        await notifyFailure(result.code);
        return;
      }
      const confirmed = await ui.confirm(MESSAGES.previewConfirmTitle, MESSAGES.previewConfirmMessage);
      if (!confirmed) return;
      controller.stop("preview");
      result = controller.test(phrase, ctx);
    }
    if (!result.ok) await notifyFailure(result.code);
    else await ui.notify(MESSAGES.previewStarted, "info");
  };
  const stop = async (): Promise<void> => {
    const result = controller.stop("user");
    await ui.notify(stopMessage(result.stopped, result.cleared), "info");
  };
  const settings = async (): Promise<void> => {
    if (ctx.mode !== "tui" || ctx.hasUI !== true) {
      await ui.notify(MESSAGES.settingsUnavailable, "warning");
      return;
    }
    while (true) {
      const status = await controller.status(ctx);
      const choices = settingsMenuChoices(status);
      const selected = await ui.select(MESSAGES.settingsTitle, choices.map((entry) => entry.label));
      if (selected === undefined) return;
      const action = choices.find((entry) => entry.label === selected)?.action;
      if (!action) return;
      switch (action) {
        case "toggle": await setEnabled(!status.enabled); break;
        case "voice": await chooseVoice(status.voice); break;
        case "preview": await preview(MESSAGES.defaultTestPhrase); break;
        case "stop": await stop(); break;
        case "player":
        case "auth":
        case "path":
        case "status": await ui.notify(formatStatus(status), "info"); break;
        case "done": return;
      }
    }
  };

  try {
    const { command, rest } = parse(args);
    if (!command || command === "status") {
      await ui.notify(formatStatus(await controller.status(ctx)), "info");
    } else if (command === "settings") {
      await settings();
    } else if (command === "on") {
      await setEnabled(true);
    } else if (command === "off") {
      await setEnabled(false);
    } else if (command === "stop") {
      await stop();
    } else if (command === "test") {
      await preview(rest || MESSAGES.defaultTestPhrase);
    } else if (command === "voice") {
      if (rest) {
        const result = await controller.setVoice(rest);
        if (!result.ok) await notifyFailure(result.code);
        else await ui.notify(voiceMessage(result.value), "info");
      } else {
        await chooseVoice((await controller.status(ctx)).voice);
      }
    } else if (command === "help") {
      await ui.notify(HELP, "info");
    } else {
      await ui.notify(MESSAGES.unknownCommand, "warning");
    }
  } catch {
    try { await ui.notify(MESSAGES.unexpected, "error"); } catch {}
  }
}
