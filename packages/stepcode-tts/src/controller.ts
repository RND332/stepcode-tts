import { authFromEnv, type SpeechAuth } from "./auth.ts";
import { SpeechError, synthesizeStream } from "./client.ts";
import { createPhraseTiming, wordSpans } from "./highlight.ts";
import { failureMessage, failureType, MESSAGES } from "./messages.ts";
import { playPcmStream } from "./player.ts";
import { SettingsStoreError, type SettingsStore } from "./settings.ts";
import { createAssistantStream, type AssistantStream } from "./stream.ts";
import { branchMatches, captureBranch, MAX_SPEECH_CODE_POINTS, prepareSpeechText } from "./text.ts";
import { PCM_BYTES_PER_SECOND, type Activity, type BranchMark, type Clock, type CommandFailureCode, type CommandResult, type ControllerContext, type Eligibility, type EnableResult, type LastOutcome, type Phrase, type PhraseDraft, type Settings, type SpeechFailureCode, type SpeechSource, type StatusView, type StopReason, type StopResult, type TestResult, type TranscriptView, type VoiceResult } from "./types.ts";

export interface SettledEvent {
  readonly failure?: unknown;
  readonly aborted?: boolean;
}

export interface ControllerPorts {
  readonly settings: Pick<SettingsStore, "filePath" | "start" | "refresh" | "snapshot" | "snapshotHealth" | "setEnabled" | "setVoice">;
  readonly resolveAuth: (ctx: ControllerContext) => Promise<SpeechAuth | undefined>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly synthesizeStream?: typeof synthesizeStream;
  readonly playPcmStream?: typeof playPcmStream;
  readonly clock?: Clock;
  readonly onTranscript?: (view: TranscriptView) => void;
  readonly onClearTranscript?: () => void;
  readonly onView?: (view: StatusView) => void;
  readonly onNotify?: (message: string, type: "info" | "warning" | "error") => void;
}

export interface Controller {
  startSession(ctx: ControllerContext): Promise<void>;
  startRun(ctx: ControllerContext): void;
  messageStart(event: unknown, ctx: ControllerContext): void;
  messageUpdate(event: unknown, ctx: ControllerContext): void;
  messageEnd(event: unknown, ctx: ControllerContext): void;
  settled(event: SettledEvent, ctx: ControllerContext): void;
  invalidate(): void;
  stop(reason?: StopReason): StopResult;
  shutdown(): Promise<void>;
  test(phrase: string, ctx: ControllerContext): CommandResult<TestResult>;
  setEnabled(enabled: boolean): Promise<CommandResult<EnableResult>>;
  setVoice(voice: string): Promise<CommandResult<VoiceResult>>;
  status(ctx: ControllerContext): Promise<StatusView>;
}

interface ActiveSpeech {
  readonly phrase: Phrase;
  readonly abort: AbortController;
  readonly source: SpeechSource;
}

interface StreamRecord {
  readonly id: number;
  readonly generation: number;
  readonly branchMark: BranchMark;
  readonly ctx: ControllerContext;
  readonly reducer: AssistantStream;
  readonly ignoreEnabled: boolean;
  spokenEnd: number;
  state: TranscriptView["state"];
  finalized: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface QueuedPhrase {
  readonly phrase: Phrase;
  readonly ctx: ControllerContext;
  readonly source: SpeechSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assistantEventType(event: unknown): string | undefined {
  if (!isRecord(event) || !isRecord(event.assistantMessageEvent)) return undefined;
  return typeof event.assistantMessageEvent.type === "string" ? event.assistantMessageEvent.type : undefined;
}

function messageRole(event: unknown): unknown {
  return isRecord(event) && isRecord(event.message) ? event.message.role : undefined;
}

function speechFailureCode(error: SpeechError): SpeechFailureCode | undefined {
  switch (error.code) {
    case "auth_missing": return "auth_missing";
    case "auth_error": return "auth_rejected";
    case "rate_limited": return "rate_limited";
    case "timeout": return "timeout";
    case "network_error": return "network_error";
    case "http_error": return "request_rejected";
    case "upstream_error": return "upstream_failure";
    case "response_too_large": return "response_too_large";
    case "empty_response":
    case "invalid_audio":
    case "invalid_stream":
    case "incomplete_stream":
    case "invalid_audio_chunk": return "invalid_audio";
    case "aborted": return undefined;
  }
}

function settingsErrorCode(error: unknown): CommandFailureCode {
  if (error instanceof SettingsStoreError) return error.code;
  return "save_failed";
}

function commandFailure<T>(code: CommandFailureCode): CommandResult<T> {
  return { ok: false, code };
}

export function createController(ports: ControllerPorts): Controller {
  let generation = 0;
  let active: ActiveSpeech | undefined;
  let queue: QueuedPhrase[] = [];
  let pumping: Promise<void> | undefined;
  let streams = new Map<number, StreamRecord>();
  let currentStreamId: number | undefined;
  let displayedStreamId: number | undefined;
  let lastView: TranscriptView | undefined;
  let testStreamId: number | undefined;
  let nextStreamId = 0;
  let nextPhraseId = 0;
  let nextSequence = 0;
  let stopped = false;
  let outcome: LastOutcome = { kind: "none" };
  let authState: StatusView["auth"] = "unknown";
  let statusContext: ControllerContext | undefined;
  const synth = ports.synthesizeStream ?? synthesizeStream;
  const play = ports.playPcmStream ?? playPcmStream;
  const clock = ports.clock ?? { now: () => performance.now() };

  const eligibility = (ctx: ControllerContext | undefined): Eligibility => {
    const health = ports.settings.snapshotHealth();
    if (health.kind === "malformed" || health.kind === "unreadable") return { kind: "blocked", reason: "settings_invalid" };
    if (stopped) return { kind: "blocked", reason: "stopped" };
    if (!ctx || ctx.mode !== "tui") return { kind: "blocked", reason: "not_tui" };
    if (!ports.settings.snapshot().enabled) return { kind: "blocked", reason: "disabled" };
    return { kind: "eligible" };
  };
  const activity = (): Activity => active
    ? { kind: "speaking", source: active.source, queued: queue.length }
    : { kind: "idle", queued: queue.length };
  const view = (): StatusView => {
    const settings = ports.settings.snapshot();
    return {
      enabled: settings.enabled,
      eligibility: eligibility(statusContext),
      activity: activity(),
      lastOutcome: outcome,
      auth: authState,
      settingsHealth: ports.settings.snapshotHealth(),
      voice: settings.voice,
      playerCommand: settings.player.command,
      settingsPath: ports.settings.filePath,
    };
  };
  const emit = () => { try { ports.onView?.(view()); } catch {} };
  const notify = (message: string, type: "info" | "warning" | "error" = "info") => { try { ports.onNotify?.(message, type); } catch {} };
  const transcript = (stream: StreamRecord): TranscriptView => ({ text: stream.reducer.transcript, spokenEnd: stream.spokenEnd, state: stream.state });
  const emitTranscript = (stream: StreamRecord) => {
    if (displayedStreamId !== stream.id) return;
    lastView = transcript(stream);
    try { ports.onTranscript?.(lastView); } catch {}
  };
  const displayStream = (stream: StreamRecord) => {
    displayedStreamId = stream.id;
    emitTranscript(stream);
  };
  const reset = (clearTranscript: boolean) => {
    generation++;
    const previous = active;
    active = undefined;
    previous?.abort.abort();
    queue = [];
    for (const stream of streams.values()) if (stream.timer) clearTimeout(stream.timer);
    streams.clear();
    currentStreamId = undefined;
    displayedStreamId = undefined;
    testStreamId = undefined;
    if (clearTranscript) {
      lastView = undefined;
      try { ports.onClearTranscript?.(); } catch {}
    }
  };
  const eligible = (ctx: ControllerContext, ignoreEnabled = false) => {
    const health = ports.settings.snapshotHealth();
    return !stopped && ctx.mode === "tui" && (ignoreEnabled || (health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled));
  };
  const isCurrent = (item: QueuedPhrase, job: ActiveSpeech) => {
    const { phrase, ctx } = item;
    const health = ports.settings.snapshotHealth();
    return !stopped && active?.phrase.id === job.phrase.id && phrase.generation === generation && !job.abort.signal.aborted && !ctx.signal?.aborted
      && ctx.mode === "tui" && (phrase.ignoreEnabled || (health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled)) && branchMatches(phrase.branchMark, ctx);
  };
  const enqueueDrafts = (stream: StreamRecord, drafts: readonly PhraseDraft[]) => {
    const settings = ports.settings.snapshot();
    for (const draft of drafts) {
      const phrase: Phrase = {
        id: ++nextPhraseId,
        streamId: stream.id,
        sequence: ++nextSequence,
        generation: stream.generation,
        branchMark: stream.branchMark,
        text: draft.text,
        transcriptStart: draft.transcriptStart,
        transcriptEnd: draft.transcriptEnd,
        words: wordSpans(draft.text),
        voice: settings.voice,
        player: settings.player,
        ignoreEnabled: stream.ignoreEnabled,
      };
      queue.push({ phrase, ctx: stream.ctx, source: stream.ignoreEnabled ? "preview" : "auto" });
    }
    if (drafts.length > 0) emitTranscript(stream);
    pump();
  };
  const flushStream = (stream: StreamRecord) => {
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = undefined;
    if (stream.finalized) return;
    enqueueDrafts(stream, stream.reducer.flush());
  };
  const armIdleFlush = (stream: StreamRecord) => {
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = setTimeout(() => flushStream(stream), 250);
  };
  const createStream = (ctx: ControllerContext, ignoreEnabled: boolean): StreamRecord => {
    const stream: StreamRecord = {
      id: ++nextStreamId,
      generation,
      branchMark: captureBranch(ctx),
      ctx,
      reducer: createAssistantStream({ id: nextStreamId, generation, branchMark: captureBranch(ctx) }),
      ignoreEnabled,
      spokenEnd: 0,
      state: "waiting",
      finalized: false,
    };
    streams.set(stream.id, stream);
    currentStreamId = stream.id;
    return stream;
  };
  const failSpeech = (code: SpeechFailureCode, stream: StreamRecord): void => {
    outcome = { kind: "failed", code };
    if (code === "auth_rejected") authState = "rejected";
    if (code === "auth_missing") authState = "missing";
    stream.state = "error";
    emitTranscript(stream);
    notify(failureMessage(code, ports.settings.filePath), failureType(code));
    emit();
  };
  const speak = async (item: QueuedPhrase, job: ActiveSpeech): Promise<void> => {
    const { phrase, ctx } = item;
    const stream = streams.get(phrase.streamId);
    if (!stream) return;
    displayStream(stream);
    stream.state = "speaking";
    emitTranscript(stream);
    try {
      const auth = await ports.resolveAuth(ctx);
      authState = auth || authFromEnv(ports.env) ? "present" : "missing";
      if (!isCurrent(item, job)) return;
      if (!auth && !authFromEnv(ports.env)) {
        failSpeech("auth_missing", stream);
        return;
      }
      const signal = AbortSignal.any([job.abort.signal, ctx.signal ?? job.abort.signal]);
      const timing = createPhraseTiming(phrase.text);
      let totalBytes = 0;
      let synthesisDone = false;
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        for await (const bytes of synth({ text: phrase.text, voice: phrase.voice }, { auth, env: ports.env, signal })) {
          if (!isCurrent(item, job)) throw new SpeechError("aborted");
          totalBytes += bytes.byteLength;
          yield bytes;
        }
        if (!isCurrent(item, job)) throw new SpeechError("aborted");
        synthesisDone = true;
      })();
      const result = await play({
        chunks,
        config: phrase.player,
        env: ports.env,
        signal,
        clock,
        onProgress: (progress) => {
          if (!isCurrent(item, job)) return;
          const bufferedMs = totalBytes / PCM_BYTES_PER_SECOND * 1000;
          const durationMs = synthesisDone ? bufferedMs : Math.max(timing.estimatedDurationMs, bufferedMs);
          const target = phrase.transcriptStart + timing.offsetAt(progress.playedMs, durationMs, synthesisDone);
          stream.spokenEnd = Math.max(stream.spokenEnd, Math.min(stream.reducer.transcript.length, target));
          emitTranscript(stream);
        },
      });
      if (!isCurrent(item, job)) return;
      if (result.kind === "cancelled") return;
      if (result.kind === "error") {
        failSpeech(result.code === "player_missing" ? "player_missing" : "player_failed", stream);
        return;
      }
      stream.spokenEnd = phrase.transcriptEnd;
      stream.state = "waiting";
      outcome = { kind: "played", source: item.source };
      emitTranscript(stream);
    } catch (error) {
      if (!isCurrent(item, job)) return;
      const code = error instanceof SpeechError ? speechFailureCode(error) : "request_rejected";
      if (code) failSpeech(code, stream);
    }
  };
  const pump = (): void => {
    if (pumping || stopped) return;
    pumping = (async () => {
      while (!stopped && queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        const health = ports.settings.snapshotHealth();
        if (item.phrase.generation !== generation || !branchMatches(item.phrase.branchMark, item.ctx)
          || !(item.phrase.ignoreEnabled || (health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled))) continue;
        const job: ActiveSpeech = { phrase: item.phrase, abort: new AbortController(), source: item.source };
        active = job;
        emit();
        await speak(item, job);
        if (active?.phrase.id === item.phrase.id) active = undefined;
        if (item.phrase.generation !== generation || stopped) break;
        emit();
      }
    })().finally(() => {
      pumping = undefined;
      if (!stopped && queue.length > 0) pump();
      else if (testStreamId !== undefined && outcome.kind === "played" && outcome.source === "preview") {
        testStreamId = undefined;
        notify(MESSAGES.previewFinished);
      }
      emit();
    });
  };
  const stopSpeech = (reason: StopReason = "user"): StopResult => {
    const stopped = active ? 1 : 0;
    const cleared = queue.length;
    if (stopped === 0 && cleared === 0) return { stopped: 0, cleared: 0 };
    const preserved = lastView;
    const wasActive = active !== undefined;
    reset(false);
    outcome = { kind: "cancelled", reason };
    if (wasActive && preserved) {
      lastView = { ...preserved, state: "stopped" };
      try { ports.onTranscript?.(lastView); } catch {}
    }
    emit();
    return { stopped, cleared };
  };

  return {
    async startSession(ctx) {
      await ports.settings.start();
      reset(true);
      stopped = false;
      statusContext = ctx;
      outcome = { kind: "none" };
      authState = "unknown";
      emit();
    },
    startRun(ctx) { statusContext = ctx; emit(); },
    messageStart(event, ctx) {
      statusContext = ctx;
      if (messageRole(event) !== "assistant" || !eligible(ctx)) return;
      const previous = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (previous) flushStream(previous);
      const stream = createStream(ctx, false);
      if (!active && queue.length === 0) displayStream(stream);
    },
    messageUpdate(event, ctx) {
      statusContext = ctx;
      if (!eligible(ctx)) return;
      const type = assistantEventType(event);
      if (type !== "text_delta" && type !== "text_end" && type !== "toolcall_start") return;
      let stream = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (!stream && type === "text_delta") stream = createStream(ctx, false);
      if (!stream || stream.finalized) return;
      const drafts = stream.reducer.push(event);
      if (Array.from(stream.reducer.transcript).length > MAX_SPEECH_CODE_POINTS) {
        enqueueDrafts(stream, drafts.filter((draft) => draft.transcriptEnd <= MAX_SPEECH_CODE_POINTS));
        stream.finalized = true;
        if (stream.timer) clearTimeout(stream.timer);
        stream.timer = undefined;
        stream.state = "error";
        emitTranscript(stream);
        notify(MESSAGES.replyTooLong, "warning");
        return;
      }
      enqueueDrafts(stream, drafts);
      if (type === "text_delta") armIdleFlush(stream);
      else flushStream(stream);
    },
    messageEnd(event, ctx) {
      statusContext = ctx;
      if (messageRole(event) !== "assistant" || !eligible(ctx)) return;
      let stream = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (!stream) stream = createStream(ctx, false);
      if (stream.finalized) return;
      if (stream.timer) clearTimeout(stream.timer);
      const result = stream.reducer.finish(isRecord(event) ? event.message : undefined);
      stream.finalized = true;
      currentStreamId = undefined;
      enqueueDrafts(stream, result.phrases);
      if (result.reconciliation === "mismatch") notify(MESSAGES.transcriptChanged, "warning");
    },
    settled() {},
    invalidate() {
      const hadSpeech = active !== undefined || queue.length > 0;
      reset(true);
      if (hadSpeech) outcome = { kind: "cancelled", reason: "session_end" };
      emit();
    },
    stop: stopSpeech,
    async shutdown() {
      stopSpeech("session_end");
      stopped = true;
      reset(true);
      await pumping;
      emit();
    },
    test(phrase, ctx) {
      statusContext = ctx;
      if (stopped) return commandFailure("stopped");
      if (ctx.mode !== "tui") return commandFailure("not_tui");
      if (active || queue.length > 0) return commandFailure("busy");
      const text = prepareSpeechText(phrase);
      if (!text || Array.from(text).length > MAX_SPEECH_CODE_POINTS) return commandFailure("invalid_phrase");
      reset(false);
      const stream = createStream(ctx, true);
      testStreamId = stream.id;
      const result = stream.reducer.finish({ role: "assistant", content: [{ type: "text", text }] });
      stream.finalized = true;
      currentStreamId = undefined;
      enqueueDrafts(stream, result.phrases);
      displayStream(stream);
      return { ok: true, value: { started: true } };
    },
    async setEnabled(enabled) {
      await ports.settings.refresh();
      const previous = ports.settings.snapshot().enabled;
      let saved: Settings;
      try {
        saved = await ports.settings.setEnabled(enabled);
      } catch (error) {
        return commandFailure(settingsErrorCode(error));
      }
      const stopped = enabled ? { stopped: 0, cleared: 0 } : stopSpeech("disabled");
      const value: EnableResult = { enabled: saved.enabled, changed: saved.enabled !== previous, ...stopped };
      emit();
      return { ok: true, value };
    },
    async setVoice(voice) {
      await ports.settings.refresh();
      const previous = ports.settings.snapshot().voice;
      let saved: Settings;
      try {
        saved = await ports.settings.setVoice(voice);
      } catch (error) {
        return commandFailure(settingsErrorCode(error));
      }
      const value: VoiceResult = { voice: saved.voice, changed: saved.voice !== previous };
      emit();
      return { ok: true, value };
    },
    async status(ctx) {
      await ports.settings.refresh();
      statusContext = ctx;
      try {
        const auth = await ports.resolveAuth(ctx);
        const present = Boolean(auth || authFromEnv(ports.env));
        authState = present && authState === "rejected" ? "rejected" : present ? "present" : "missing";
      } catch {
        authState = "missing";
      }
      const result = view();
      emit();
      return result;
    },
  };
}
