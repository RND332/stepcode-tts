import { authFromEnv, type SpeechAuth } from "./auth.ts";
import { SpeechError, synthesizeStream } from "./client.ts";
import { createPhraseTiming, wordSpans } from "./highlight.ts";
import { playPcmStream } from "./player.ts";
import type { SettingsStore } from "./settings.ts";
import { createAssistantStream, type AssistantStream } from "./stream.ts";
import { branchMatches, captureBranch, MAX_SPEECH_CODE_POINTS, prepareSpeechText } from "./text.ts";
import { PCM_BYTES_PER_SECOND, type BranchMark, type Clock, type ControllerContext, type OutcomeCode, type Phrase, type PhraseDraft, type StatusView, type TranscriptView } from "./types.ts";

export interface SettledEvent {
  readonly failure?: unknown;
  readonly aborted?: boolean;
}

export interface ControllerPorts {
  readonly settings: Pick<SettingsStore, "start" | "refresh" | "snapshot" | "setEnabled" | "setVoice">;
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
  stop(): void;
  shutdown(): Promise<void>;
  test(phrase: string, ctx: ControllerContext): void;
  setEnabled(enabled: boolean): Promise<void>;
  setVoice(voice: string): Promise<void>;
  status(ctx: ControllerContext): Promise<StatusView>;
}

interface ActiveSpeech {
  readonly phrase: Phrase;
  readonly abort: AbortController;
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
  let outcome: OutcomeCode = "idle";
  let authState: StatusView["auth"] = "missing";
  const synth = ports.synthesizeStream ?? synthesizeStream;
  const play = ports.playPcmStream ?? playPcmStream;
  const clock = ports.clock ?? { now: () => performance.now() };

  const view = (): StatusView => {
    const settings = ports.settings.snapshot();
    const footer = active ? "tts active" : settings.enabled ? "tts on" : "tts off";
    let message = settings.enabled ? "Auto-speech is on." : "Auto-speech is off.";
    if (active) message = "Speech is active.";
    else if (outcome === "auth_missing") message = "Speech authentication is missing.";
    else if (outcome === "player_missing") message = "Speech player is missing.";
    else if (outcome === "request_failed" || outcome === "player_failed") message = "Speech failed.";
    else if (outcome === "cancelled") message = "Speech was stopped.";
    return { message, footer, auth: authState };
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
  const eligible = (ctx: ControllerContext, ignoreEnabled = false) => !stopped && ctx.mode === "tui" && (ignoreEnabled || ports.settings.snapshot().enabled);
  const isCurrent = (item: QueuedPhrase, job: ActiveSpeech) => {
    const { phrase, ctx } = item;
    return !stopped && active?.phrase.id === job.phrase.id && phrase.generation === generation && !job.abort.signal.aborted
      && ctx.mode === "tui" && (phrase.ignoreEnabled || ports.settings.snapshot().enabled) && branchMatches(phrase.branchMark, ctx);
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
      queue.push({ phrase, ctx: stream.ctx });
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
        outcome = "auth_missing";
        stream.state = "error";
        emitTranscript(stream);
        notify("Speech authentication is missing.", "error");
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
        stream.state = "error";
        emitTranscript(stream);
        if (result.code === "player_missing") {
          outcome = "player_missing";
          notify("Speech player is missing. Install FFmpeg/ffplay for the default player, or configure player.command.", "error");
        } else {
          outcome = "player_failed";
          notify("Speech failed.", "error");
        }
        return;
      }
      stream.spokenEnd = phrase.transcriptEnd;
      stream.state = "waiting";
      outcome = "played";
      emitTranscript(stream);
    } catch (error) {
      if (!isCurrent(item, job)) return;
      stream.state = "error";
      emitTranscript(stream);
      if (error instanceof SpeechError) outcome = error.code === "auth_missing" ? "auth_missing" : error.code === "aborted" ? "cancelled" : "request_failed";
      else outcome = "request_failed";
      if (outcome !== "cancelled") notify(outcome === "auth_missing" ? "Speech authentication is missing." : "Speech failed.", "error");
    }
  };
  const pump = (): void => {
    if (pumping || stopped) return;
    pumping = (async () => {
      while (!stopped && queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        if (item.phrase.generation !== generation || !branchMatches(item.phrase.branchMark, item.ctx)
          || !(item.phrase.ignoreEnabled || ports.settings.snapshot().enabled)) continue;
        const job: ActiveSpeech = { phrase: item.phrase, abort: new AbortController() };
        active = job;
        outcome = "idle";
        emit();
        await speak(item, job);
        if (active?.phrase.id === item.phrase.id) active = undefined;
        if (item.phrase.generation !== generation || stopped) break;
        emit();
      }
    })().finally(() => {
      pumping = undefined;
      if (!stopped && queue.length > 0) pump();
      else if (testStreamId !== undefined && outcome === "played") {
        testStreamId = undefined;
        notify("Speech finished.");
      }
      emit();
    });
  };

  return {
    async startSession(ctx) {
      await ports.settings.start();
      reset(true);
      stopped = false;
      emit();
    },
    startRun() { emit(); },
    messageStart(event, ctx) {
      if (messageRole(event) !== "assistant" || !eligible(ctx)) return;
      const previous = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (previous) flushStream(previous);
      const stream = createStream(ctx, false);
      if (!active && queue.length === 0) displayStream(stream);
    },
    messageUpdate(event, ctx) {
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
        notify("Speech reply is too long.", "warning");
        return;
      }
      enqueueDrafts(stream, drafts);
      if (type === "text_delta") armIdleFlush(stream);
      else flushStream(stream);
    },
    messageEnd(event, ctx) {
      if (messageRole(event) !== "assistant" || !eligible(ctx)) return;
      let stream = currentStreamId === undefined ? undefined : streams.get(currentStreamId);
      if (!stream) stream = createStream(ctx, false);
      if (stream.finalized) return;
      if (stream.timer) clearTimeout(stream.timer);
      const result = stream.reducer.finish(isRecord(event) ? event.message : undefined);
      stream.finalized = true;
      currentStreamId = undefined;
      enqueueDrafts(stream, result.phrases);
      if (result.reconciliation === "mismatch") notify("Speech text changed while streaming.", "warning");
    },
    settled() {},
    invalidate() { reset(true); emit(); },
    stop() {
      const preserved = lastView;
      reset(false);
      outcome = "cancelled";
      if (preserved) {
        lastView = { ...preserved, state: "stopped" };
        try { ports.onTranscript?.(lastView); } catch {}
      }
      emit();
    },
    async shutdown() {
      stopped = true;
      reset(true);
      await pumping;
      emit();
    },
    test(phrase, ctx) {
      if (stopped || ctx.mode !== "tui") return;
      const text = prepareSpeechText(phrase);
      if (!text || Array.from(text).length > 8000) {
        notify("Speech test phrase is invalid.", "warning");
        return;
      }
      reset(true);
      const stream = createStream(ctx, true);
      testStreamId = stream.id;
      const result = stream.reducer.finish({ role: "assistant", content: [{ type: "text", text }] });
      stream.finalized = true;
      currentStreamId = undefined;
      enqueueDrafts(stream, result.phrases);
      displayStream(stream);
    },
    async setEnabled(enabled) {
      if (!enabled) stop();
      await ports.settings.setEnabled(enabled);
      emit();
    },
    async setVoice(voice) {
      if (!voice.trim()) return;
      await ports.settings.setVoice(voice);
      emit();
    },
    async status(ctx) {
      await ports.settings.refresh();
      const auth = await ports.resolveAuth(ctx);
      authState = auth || authFromEnv(ports.env) ? "present" : "missing";
      const result = view();
      emit();
      return result;
    },
  };
}
