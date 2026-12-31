# Step Code TTS product spec and design

## Problem

Step Code 0.84.4 exposes assistant message deltas and lifecycle events but has no audio playback API. The extension must speak every user-visible assistant output message while auto-speech is enabled, including intermediate output before tool calls and final output after a run settles. It must never speak tool calls, tool results, thinking, reasoning, user messages, system messages, or host metadata. Speech must stay ordered, cancellable, private, and within StepFun's 1,000-character request limit.

## Definitions

- An output message is a complete assistant-role message committed to the active session branch that contains at least one user-visible text block. It may be intermediate or final.
- A phrase is a normalized, user-visible text segment cut from streamed assistant text at a sentence boundary, newline, idle flush, or request-size limit.
- Excluded content means user messages, tool calls, tool results, thinking blocks, reasoning blocks, system messages, host messages, and hidden metadata.
- The active branch is the current session branch. Messages from other branches are stale.

## Usage

Auto-speech is opt-in and TUI-only. `/tts on` enables it and starts eligibility at the current branch tip. Existing history is not replayed. `/tts off` disables auto-speech, cancels active speech, and clears the queue. `/tts stop` cancels active speech and clears the queue without disabling auto-speech. `/tts test` speaks a phrase while disabled, `/tts voice` selects a voice, `/tts status` shows state, and `/tts help` lists commands.

When enabled, assistant text deltas are assembled into phrases and queued in arrival order. A mixed assistant message contributes only its text blocks, in their original order. The extension speaks complete phrases, not individual tokens. A widget above the editor shows the normalized speech transcript and turns words green as playback advances.

## Shape

One controller owns the active request, FIFO speech queue, branch mark, generation, progress, and last outcome. A pure stream reducer selects text deltas from the active assistant message, ignores thinking and tool-call events, reconciles the authoritative final message, and splits normalized speech into deterministic phrases of at most 1,000 Unicode code points. Boundary modules own settings JSON, the StepFun HTTP SSE request, raw PCM playback, and the TUI widget.

The client resolves Step provider auth from the live Step Code model registry, falls back to `STEPFUN_API_KEY`, and posts `stepaudio-3-tts` requests to the matching official endpoint. Step Plan uses `https://api.stepfun.ai/step_plan/v1/audio/speech`; pay-as-you-go uses `https://api.stepfun.ai/v1/audio/speech`. It reads bounded SSE responses and decodes raw PCM chunks without logging request text or credentials. The resolved credential is used only for known StepFun endpoints, not an arbitrary model base URL. The player uses `node:child_process.spawn` with `shell: false`, pipes PCM audio over stdin, and receives an environment without the resolved credential.

## Invariants

- Every new output message on the active branch is eligible exactly once, whether intermediate or final.
- Output messages are spoken in branch commit order. New output appends to the queue and never cancels earlier queued output.
- Mixed assistant messages speak only their text blocks. Tool calls, tool results, thinking, and reasoning blocks are ignored.
- User messages, tool messages, thinking, reasoning, system messages, host messages, and hidden metadata are never spoken.
- Enabling auto-speech starts at the current branch tip. Existing branch history is not replayed.
- Complete phrases are spoken. Individual tokens and partial words are not sent to TTS.
- Assistant text is spoken as it streams. The first phrase does not wait for `agent_settled`.
- `agent_settled` is not a speech trigger, so streamed text is not replayed.
- A TUI widget shows the normalized transcript and marks words with the theme's success color as playback advances.
- Word timing inside a phrase is estimated from PCM duration and elapsed playback time. Phrase completion is confirmed by successful player exit.
- Fenced code and Markdown noise are removed. Parenthetical words remain, but literal parentheses are removed so StepFun does not treat them as instructions.
- Replies over 8,000 Unicode code points are skipped rather than truncated.
- One speech job is active. Queued messages wait for the active job to finish.
- Branch changes and session invalidation cancel active speech and clear the queue.
- `/tts off` and `/tts stop` cancel active speech and clear the queue.
- A failed message is reported and does not silently discard later queued messages.
- Every await boundary checks request generation and branch identity.
- Settings writes are serialized, atomic, and mode `0600`.

## Tradeoffs

- Phrase-level SSE synthesis starts audio before the full message is complete at the cost of more requests and small gaps between phrases.
- A FIFO queue preserves every output message at the cost of latency and possible backlog.
- Raw PCM stdin playback avoids temporary audio files and exposes exact audio duration, but requires a pipe-capable player configured for signed 16-bit little-endian, 24 kHz, mono input.
- Green-word timing is estimated within a phrase because StepFun does not return word timestamps.
- The seven official voices are a static catalog. Cloned voice IDs can still be entered directly.

## Alternatives considered

Final-only selection was rejected because it drops intermediate output messages. Latest-wins cancellation was rejected because it drops earlier output instead of reading every message. Command-only playback was rejected because it does not provide hands-free reply speaking. Token-by-token synthesis was rejected because it fragments words and prosody. Path-based temporary files were rejected because stdin playback keeps reply audio off disk.

## Verification

Implementation verification must cover all of the following:

- Multiple output messages from one run are all spoken in order.
- The first phrase starts synthesis before `message_end` and `agent_settled`.
- Intermediate output before a tool call and final output after a tool result are both spoken.
- Streamed text is not replayed when the final message arrives.
- Mixed assistant messages speak text blocks while ignoring tool calls, tool results, thinking, and reasoning.
- User, tool, thinking, reasoning, system, and host messages are not spoken.
- Enabling auto-speech does not replay existing branch history.
- Duplicate branch entries are spoken at most once.
- Branch changes, `/tts off`, and `/tts stop` cancel active speech and clear queued output.
- A failed message does not silently discard later queued messages.
- SSE frames split across network chunks decode correctly, malformed audio is rejected, and abort cancels the reader.
- PCM chunks reach the player in order with backpressure, and progress is derived from exact PCM byte duration.
- The widget turns heard words green, wraps to the terminal width, and never styles thinking or tool-call content.
- Text selection, chunking, settings, HTTP mapping, player lifecycle, cancellation, staleness, missing-player guidance, and privacy remain covered.
- A real `step install` smoke test installs the package into an isolated home and agent directory, then the real Step loader registers `/tts` without network access.
- A live TUI smoke test resolves Step provider OAuth through a real Step Code context, synthesizes multiple output messages with `stepaudio-3-tts`, and completes default `ffplay` playback in order.
