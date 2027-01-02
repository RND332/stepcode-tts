declare module "@step-harness/coding-agent" {
  export const STEPCODE_VERSION: {
    readonly value: string;
  };

  export function getAgentDir(): string;

  export interface Theme {
    fg(color: string, text: string): string;
  }

  export interface ThemeInfo {
    readonly name: string;
  }

  export interface MarkdownTransformerContext {
    readonly messageType: "user" | "assistant" | "assistant-thinking";
    readonly isStreaming: boolean;
    readonly availableWidth: number;
  }

  export interface ExtensionUIContext {
    readonly theme: ThemeInfo;
    getTheme(name: string): Theme | undefined;
    setTheme(theme: Theme): void;
    setStatus(key: string, text: string): void;
    notify(message: string, type?: "info" | "warning" | "error"): void | Promise<void>;
    select(title: string, options: readonly string[]): Promise<string | undefined>;
    confirm(title: string, message: string): Promise<boolean>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
    setWidget(
      id: string,
      factory: (
        tui: { readonly requestRender: (force?: boolean) => void },
        theme: unknown,
      ) => { render(width: number): string[]; invalidate(): void },
      options: { readonly placement: "aboveEditor" },
    ): void;
  }

  export interface ExtensionContext {
    readonly mode: "tui" | "rpc" | "json" | "print";
    readonly hasUI?: boolean;
    readonly isIdle: () => boolean;
    readonly sessionManager: {
      getBranch(): readonly import("../src/types.ts").BranchEntry[];
    };
    readonly signal?: AbortSignal;
    readonly model?: { readonly baseUrl?: string };
    readonly modelRegistry?: {
      getProviderAuth?(id: string): unknown | Promise<unknown>;
      getApiKeyForProvider?(id: string): unknown | Promise<unknown>;
      getProvider?(id: string): unknown | Promise<unknown>;
    };
    readonly ui: ExtensionUIContext;
  }

  export type ExtensionEventName =
    | "session_start"
    | "before_agent_start"
    | "agent_start"
    | "message_start"
    | "message_update"
    | "message_end"
    | "agent_settled"
    | "input"
    | "session_before_switch"
    | "session_before_fork"
    | "session_before_tree"
    | "session_tree"
    | "session_before_compact"
    | "session_compact"
    | "session_compact_failed"
    | "session_shutdown";

  export interface ExtensionEventMap {
    session_start: unknown;
    before_agent_start: { readonly systemPrompt: string };
    agent_start: unknown;
    message_start: unknown;
    message_update: unknown;
    message_end: unknown;
    agent_settled: unknown;
    input: unknown;
    session_before_switch: unknown;
    session_before_fork: unknown;
    session_before_tree: unknown;
    session_tree: unknown;
    session_before_compact: unknown;
    session_compact: unknown;
    session_compact_failed: unknown;
    session_shutdown: unknown;
  }

  export interface ExtensionAPI {
    registerCommand(name: string, options: {
      description: string;
      handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
    }): void;
    registerMarkdownTransformer(transform: (
      markdown: string,
      context: MarkdownTransformerContext,
    ) => string): void;
    on<E extends ExtensionEventName>(
      event: E,
      handler: (event: ExtensionEventMap[E], ctx: ExtensionContext) => unknown,
    ): void;
  }
}
