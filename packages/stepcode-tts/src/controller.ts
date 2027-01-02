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
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly synthesizeStream?: typeof synthesizeStream | undefined;
  readonly playPcmStream?: typeof playPcmStream | undefined;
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
  readonly message: unknown;
  messageId?: string | undefined;
  entryId?: string | undefined;
  readonly generation: number;
  readonly branchMark: BranchMark;
  readonly ctx: ControllerContext;
  readonly reducer: AssistantStream;
  readonly ignoreEnabled: boolean;
  spokenEnd: number;
  highlightBarrier?: number | undefined;
  state: TranscriptView["state"];
  finalized: boolean;
  sealed: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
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

function responseIdForMessage(message: unknown): string | undefined {
  return isRecord(message) && typeof message.responseId === "string" && message.responseId.length > 0
    ? message.responseId
    : undefined;
}

function entryIdForMessage(ctx: ControllerContext, message: unknown): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  const objectIdentity = isRecord(message) ? message : undefined;
  if (objectIdentity) {
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      if (entry?.type === "message" && typeof entry.id === "string" && entry.message === objectIdentity) return entry.id;
    }
  }
  const responseId = responseIdForMessage(message);
  if (responseId) {
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      if (entry?.type === "message" && typeof entry.id === "string" && responseIdForMessage(entry.message) === responseId) return entry.id;
    }
  }
  return undefined;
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
  let runEligible = false;
  let finalizedEntryIds = new Set<string>();
  let finalizedResponseIds = new Set<string>();
  let finalizedMessages = new WeakSet<object>();
  let outcome: LastOutcome = { kind: "none" };
  let authState: StatusView["auth"] = "unknown";
  let statusContext: ControllerContext | undefined;
  const synth = ports.synthesizeStream ?? synthesizeStream;
  const play = ports.playPcmStream ?? playPcmStream;
  const clock = ports.clock ?? { now: () => performance.now() };
  const streamForMessage = (message: unknown): StreamRecord | undefined => {
    const objectIdentity = isRecord(message) ? message : undefined;
    if (objectIdentity) {
      for (const stream of streams.values()) {
        if (!stream.finalized && stream.message === objectIdentity) return stream;
      }
    }
    const responseId = responseIdForMessage(message);
    if (responseId) {
      for (const stream of streams.values()) {
        if (!stream.finalized && responseIdForMessage(stream.message) === responseId) return stream;
      }
    }
    return undefined;
  };
  const finalizedStreamForMessage = (ctx: ControllerContext, message: unknown): StreamRecord | undefined => {
    const objectIdentity = isRecord(message) ? message : undefined;
    if (objectIdentity) {
      for (const stream of streams.values()) {
        if (stream.finalized && stream.message === objectIdentity) return stream;
      }
    }
    const responseId = responseIdForMessage(message);
    if (responseId) {
      for (const stream of streams.values()) {
        if (stream.finalized && stream.messageId === responseId) return stream;
      }
    }
    const entryId = entryIdForMessage(ctx, message);
    if (entryId) {
      for (const stream of streams.values()) {
        if (stream.finalized && stream.entryId === entryId) return stream;
      }
    }
    return undefined;
  };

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
  const transcript = (stream: StreamRecord): TranscriptView => ({
    streamId: stream.id,
    text: stream.reducer.transcript,
    spokenEnd: stream.spokenEnd,
    state: stream.state,
    ...(stream.messageId ? { messageId: stream.messageId } : {}),
    ...(stream.entryId ? { entryId: stream.entryId } : {}),
  });
  const emitTranscript = (stream: StreamRecord, force = false) => {
    if (!force && displayedStreamId !== stream.id) return;
    stream.entryId ??= entryIdForMessage(stream.ctx, stream.message);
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
    finalizedEntryIds.clear();
    finalizedResponseIds.clear();
    finalizedMessages = new WeakSet<object>();
    currentStreamId = undefined;
    displayedStreamId = undefined;
    testStreamId = undefined;
    runEligible = false;
    if (clearTranscript) {
      lastView = undefined;
      try { ports.onClearTranscript?.(); } catch {}
    }
  };
  const eligible = (ctx: ControllerContext, ignoreEnabled = false) => {
    const health = ports.settings.snapshotHealth();
    return !stopped && runEligible && ctx.mode === "tui" && (ignoreEnabled || (health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled));
  };
  const isCurrent = (item: QueuedPhrase, job: ActiveSpeech) => {
    const { phrase, ctx } = item;
    const health = ports.settings.snapshotHealth();
    return !stopped && active?.phrase.id === job.phrase.id && phrase.generation === generation && !job.abort.signal.aborted && !ctx.signal?.aborted
      && ctx.mode === "tui" && (phrase.ignoreEnabled || (health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled)) && branchMatches(phrase.branchMark, ctx);
  };
  const isCurrentCommand = (expectedGeneration: number, ctx: ControllerContext, branchMark: BranchMark) => {
    return expectedGeneration === generation && branchMatches(branchMark, ctx);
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
    if (stream.finalized || stream.sealed) return;
    enqueueDrafts(stream, stream.reducer.flush());
  };
  const flushIdle = (stream: StreamRecord) => {
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = undefined;
    if (stream.finalized || stream.sealed) return;
    enqueueDrafts(stream, stream.reducer.flushIdle());
  };
  const armIdleFlush = (stream: StreamRecord) => {
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = setTimeout(() => flushIdle(stream), 250);
  };
  const createStream = (ctx: ControllerContext, ignoreEnabled: boolean, message?: unknown, activate = true): StreamRecord => {
    const id = responseIdForMessage(message);
    const stream: StreamRecord = {
      id: ++nextStreamId,
      message,
      messageId: id,
      entryId: entryIdForMessage(ctx, message),
      generation,
      branchMark: captureBranch(ctx),
      ctx,
      reducer: createAssistantStream({ id: nextStreamId, generation, branchMark: captureBranch(ctx) }),
      ignoreEnabled,
      spokenEnd: 0,
      state: "waiting",
      finalized: false,
      sealed: false,
    };
    streams.set(stream.id, stream);
    if (activate) currentStreamId = stream.id;
    return stream;
  };
  const advanceHighlight = (stream: StreamRecord, target: number): void => {
    const limit = Math.min(stream.reducer.transcript.length, stream.highlightBarrier ?? Number.POSITIVE_INFINITY);
    stream.spokenEnd = Math.min(limit, Math.max(stream.spokenEnd, target));
  };
  const failSpeech = (code: SpeechFailureCode, stream: StreamRecord, phrase: Phrase): void => {
    stream.sealed = true;
    if (stream.timer) clearTimeout(stream.timer);
    stream.timer = undefined;
    queue = queue.filter((item) => item.phrase.streamId !== stream.id);
    outcome = { kind: "failed", code };
    if (code === "auth_rejected") authState = "rejected";
    if (code === "auth_missing") authState = "missing";
    stream.highlightBarrier = Math.min(stream.highlightBarrier ?? Number.POSITIVE_INFINITY, phrase.transcriptStart);
    stream.spokenEnd = Math.min(stream.spokenEnd, stream.highlightBarrier);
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
        failSpeech("auth_missing", stream, phrase);
        return;
      }
      const signal = AbortSignal.any([job.abort.signal, ctx.signal ?? job.abort.signal]);
      const sourceAbort = new AbortController();
      const timing = createPhraseTiming(phrase.text);
      let totalBytes = 0;
      let synthesisDone = false;
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        for await (const bytes of synth({ text: phrase.text, voice: phrase.voice }, { auth, env: ports.env, signal: AbortSignal.any([signal, sourceAbort.signal]) })) {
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
        onCloseProducer: () => sourceAbort.abort(),
        clock,
        onProgress: (progress) => {
          if (!isCurrent(item, job)) return;
          const bufferedMs = totalBytes / PCM_BYTES_PER_SECOND * 1000;
          const durationMs = synthesisDone ? bufferedMs : Math.max(timing.estimatedDurationMs, bufferedMs);
          const target = phrase.transcriptStart + timing.offsetAt(progress.playedMs, durationMs, false);
          advanceHighlight(stream, target);
          emitTranscript(stream);
        },
      });
      if (!isCurrent(item, job)) return;
      if (result.kind === "cancelled") return;
      if (result.kind === "error") {
        failSpeech(result.code === "player_missing" ? "player_missing" : "player_failed", stream, phrase);
        return;
      }
      advanceHighlight(stream, phrase.transcriptEnd);
      stream.state = "waiting";
      outcome = { kind: "played", source: item.source };
      emitTranscript(stream);
    } catch (error) {
      if (!isCurrent(item, job)) return;
      const code = error instanceof SpeechError ? speechFailureCode(error) : "request_rejected";
      if (code) failSpeech(code, stream, phrase);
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
        const current = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
        if (current) displayStream(current);
      }
      emit();
    });
  };
  const stopSpeech = (reason: StopReason = "user"): StopResult => {
    const stopped = active ? 1 : 0;
    const cleared = queue.length;
    const pending = stopped === 0 && cleared === 0
      ? Array.from(streams.values()).filter((stream) => !stream.finalized && !stream.sealed).length
      : 0;
    if (stopped === 0 && cleared === 0 && pending === 0) return { stopped: 0, cleared: 0 };
    active?.abort.abort();
    active = undefined;
    queue = [];
    for (const stream of streams.values()) {
      if (stream.timer) clearTimeout(stream.timer);
      stream.timer = undefined;
      if (!stream.finalized && !stream.sealed) {
        stream.sealed = true;
        stream.state = "stopped";
        if (isRecord(stream.message)) finalizedMessages.add(stream.message);
        if (stream.messageId) finalizedResponseIds.add(stream.messageId);
        if (stream.entryId) finalizedEntryIds.add(stream.entryId);
      }
    }
    outcome = { kind: "cancelled", reason };
    const displayed = displayedStreamId === undefined ? undefined : streams.get(displayedStreamId);
    if (displayed) emitTranscript(displayed);
    emit();
    return { stopped, cleared: cleared + pending };
  };

  return {
    async startSession(ctx) {
      await ports.settings.start();
      reset(true);
      stopped = false;
      statusContext = ctx;
      const health = ports.settings.snapshotHealth();
      runEligible = ctx.mode === "tui" && health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled;
      outcome = { kind: "none" };
      authState = "unknown";
      emit();
    },
    startRun(ctx) {
      statusContext = ctx;
      const health = ports.settings.snapshotHealth();
      runEligible = !stopped && ctx.mode === "tui" && health.kind !== "malformed" && health.kind !== "unreadable" && ports.settings.snapshot().enabled;
      emit();
    },
    messageStart(event, ctx) {
      statusContext = ctx;
      if (messageRole(event) !== "assistant" || !eligible(ctx)) return;
      const previous = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (previous) flushStream(previous);
      const stream = createStream(ctx, false, isRecord(event) ? event.message : undefined);
      if (!active && queue.length === 0) displayStream(stream);
    },
    messageUpdate(event, ctx) {
      statusContext = ctx;
      if (!eligible(ctx)) return;
      const type = assistantEventType(event);
      if (type !== "text_delta" && type !== "text_end" && type !== "toolcall_start") return;
      let stream = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (!stream && type === "text_delta") stream = createStream(ctx, false, isRecord(event) ? event.message : undefined);
      if (!stream || stream.finalized || stream.sealed) return;
      const drafts = stream.reducer.push(event);
      if (stream.reducer.transcriptLimitExceeded) {
        enqueueDrafts(stream, [...drafts, ...stream.reducer.flushIdle()]);
        stream.sealed = true;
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
      const message = isRecord(event) ? event.message : undefined;
      const entryId = entryIdForMessage(ctx, message);
      const responseId = responseIdForMessage(message);
      const objectIdentity = isRecord(message) ? message : undefined;
      const duplicate = (entryId && finalizedEntryIds.has(entryId))
        || (responseId && finalizedResponseIds.has(responseId))
        || (objectIdentity && finalizedMessages.has(objectIdentity));
      if (duplicate) {
        const existing = finalizedStreamForMessage(ctx, message);
        if (existing) {
          existing.messageId ??= responseId;
          existing.entryId ??= entryId;
          if (existing.messageId || existing.entryId) emitTranscript(existing, true);
        }
        return;
      }
      let stream = streamForMessage(message);
      if (!stream) {
        const matches = Array.from(streams.values()).filter((candidate) => !candidate.finalized && candidate.reducer.matchesFinal(message));
        if (matches.length === 1) stream = matches[0];
      }
      if (!stream) {
        stream = Array.from(streams.values()).find((candidate) => candidate.sealed && !candidate.finalized);
      }
      if (!stream) stream = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (!stream) stream = createStream(ctx, false, message);
      if (stream.finalized) return;
      const sealed = stream.sealed;
      stream.messageId ??= responseIdForMessage(message);
      stream.entryId ??= entryId;
      emitTranscript(stream);
      if (stream.timer) clearTimeout(stream.timer);
      const result = stream.reducer.finish(message);
      stream.finalized = true;
      if (currentStreamId === stream.id) currentStreamId = undefined;
      if (entryId) finalizedEntryIds.add(entryId);
      if (responseId) finalizedResponseIds.add(responseId);
      if (objectIdentity) finalizedMessages.add(objectIdentity);
      const tooLong = stream.reducer.transcriptLimitExceeded;
      if (!sealed) enqueueDrafts(stream, result.phrases);
      if (tooLong) {
        stream.state = "error";
        emitTranscript(stream);
        if (!sealed) notify(MESSAGES.replyTooLong, "warning");
      }
      if (result.reconciliation === "mismatch") notify(MESSAGES.transcriptChanged, "warning");
    },
    settled(event) {
      if (event.aborted) stopSpeech("aborted");
      else if (event.failure !== undefined) stopSpeech("failed");
    },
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
      const stream = createStream(ctx, true, undefined, false);
      testStreamId = stream.id;
      const result = stream.reducer.finish({ role: "assistant", content: [{ type: "text", text }] });
      stream.finalized = true;
      enqueueDrafts(stream, result.phrases);
      displayStream(stream);
      return { ok: true, value: { started: true } };
    },
    async setEnabled(enabled) {
      const commandGeneration = generation;
      const commandContext = statusContext;
      const commandBranch = commandContext ? captureBranch(commandContext) : undefined;
      await ports.settings.refresh();
      const previous = ports.settings.snapshot().enabled;
      let saved: Settings;
      try {
        saved = await ports.settings.setEnabled(enabled);
      } catch (error) {
        return commandFailure(settingsErrorCode(error));
      }
      const current = commandGeneration === generation && (!commandContext || !commandBranch || isCurrentCommand(commandGeneration, commandContext, commandBranch));
      if (current && !enabled) runEligible = false;
      const stopped = enabled || !current ? { stopped: 0, cleared: 0 } : stopSpeech("disabled");
      const value: EnableResult = { enabled: saved.enabled, changed: saved.enabled !== previous, ...stopped };
      if (current) emit();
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
      const commandGeneration = generation;
      const commandBranch = captureBranch(ctx);
      const current = () => isCurrentCommand(commandGeneration, ctx, commandBranch);
      await ports.settings.refresh();
      if (!current()) return view();
      statusContext = ctx;
      try {
        const auth = await ports.resolveAuth(ctx);
        if (!current()) return view();
        statusContext = ctx;
        const present = Boolean(auth || authFromEnv(ports.env));
        authState = present && authState === "rejected" ? "rejected" : present ? "present" : "missing";
      } catch {
        if (!current()) return view();
        statusContext = ctx;
        authState = "missing";
      }
      const result = view();
      emit();
      return result;
    },
  };
}
