# Step Code TTS product spec and design

## Problem

Step Code 0.3.1 exposes assistant message deltas and lifecycle events through `@step-harness/coding-agent` 0.84.4 but has no audio playback API. The extension supports only Step Code 0.3.1. It must speak every user-visible assistant output message while auto-speech is enabled, including intermediate output before tool calls and final output after a run settles. It must never speak tool calls, tool results, thinking, reasoning, user messages, system messages, or host metadata. Speech must stay ordered, cancellable, private, and within StepFun's 1,000-character request limit.

## Definitions

- An output message is a complete assistant-role message committed to the active session branch that contains at least one user-visible text block. It may be intermediate or final.
- A phrase is a normalized, user-visible text segment cut from streamed assistant text at a sentence boundary, newline, idle flush, or request-size limit.
- Excluded content means user messages, tool calls, tool results, thinking blocks, reasoning blocks, system messages, host messages, and hidden metadata.
- A skipped speech span is content wrapped in `<skiptts>...</skiptts>`. It remains visible in the assistant message but is excluded from TTS input and highlighting.
- The active branch is the current session branch. Messages from other branches are stale.

## Usage

Auto-speech is opt-in and TUI-only. `/tts on` enables it for the next agent run. Eligibility is latched at `agent_start`, and existing history is not replayed. Enabling mid-run does not change the current run. `/tts off` disables auto-speech, cancels active speech, and clears the queue. `/tts stop` cancels active and pending speech through the current message's final event without disabling auto-speech. Later messages remain eligible. `/tts test` speaks a phrase while disabled and preserves pending auto-speech. If speech is active, the command asks for confirmation before stopping it. `/tts voice` selects a voice without previewing it. `/tts settings` opens a looping menu for the common controls and recovery details. `/tts status` shows structured state, and `/tts help` lists commands.

When enabled, assistant text deltas are assembled into phrases and queued in arrival order. A mixed assistant message contributes only its text blocks, in their original order. The extension speaks complete phrases, not individual tokens. Spoken words turn green progressively in the assistant message as playback advances.

Before the agent loop starts, the extension appends a system instruction when auto-speech is enabled. The instruction asks the model to wrap content that should not be read aloud in `<skiptts>` tags. The TUI hides the tags while preserving their content. The stream reducer and final-text normalization remove skipped spans, including tags split across streaming deltas.

## Shape

One controller owns the active request, FIFO speech queue, branch mark, generation, progress, and last outcome. A pure stream reducer selects text deltas from the active assistant message, ignores thinking and tool-call events, reconciles the authoritative final message, and splits normalized speech into deterministic phrases of at most 1,000 Unicode code points. Boundary modules own settings JSON, the StepFun HTTP SSE request, raw PCM playback, and the TUI Markdown highlighter. A pure message module formats status, footer, help, and recovery copy. An injectable command module owns `/tts` parsing and the settings menu, while `index.ts` remains a thin Step Code adapter.

The highlighter keeps a bounded history of transcript views so completed messages remain highlighted after newer output starts. Chinese word spans are coalesced before Markdown code fences are emitted, preventing adjacent backtick delimiters from merging.

The client resolves Step provider auth from the live Step Code model registry, falls back to `STEPFUN_API_KEY`, and posts `stepaudio-3-tts` requests to the matching official endpoint. Step Plan uses `https://api.stepfun.ai/step_plan/v1/audio/speech`; pay-as-you-go uses `https://api.stepfun.ai/v1/audio/speech`. It reads bounded SSE responses and decodes raw PCM chunks without logging request text or credentials. Transient failures before the first audio byte retry with bounded backoff and `Retry-After` support. The resolved credential is used only for known StepFun endpoints, not an arbitrary model base URL. The player uses `node:child_process.spawn` with `shell: false`, pipes PCM audio over stdin, and receives an environment without the resolved credential.

## Invariants

- TTS supports only Step Code product version 0.3.1. The install wrapper rejects other versions before installation, and the extension rejects them before registration when loaded directly or through a bypassed installer.
- Every new output message on the active branch is eligible exactly once, whether intermediate or final.
- Output messages are spoken in branch commit order. New output appends to the queue and never cancels earlier queued output.
- Mixed assistant messages speak only their text blocks. Tool calls, tool results, thinking, and reasoning blocks are ignored.
- User messages, tool messages, thinking, reasoning, system messages, host messages, and hidden metadata are never spoken.
- Auto-speech eligibility is latched at `agent_start`. Enabling mid-run starts with the next run. Existing branch history is not replayed.
- Complete phrases are spoken. Individual tokens and partial words are not sent to TTS.
- Assistant text is spoken as it streams. The first phrase does not wait for `agent_settled`.
- `agent_settled` is not a speech trigger, so streamed text is not replayed.
- The TUI marks spoken words in the assistant message with the theme's success color as playback advances.
- Word timing inside a phrase is estimated from PCM duration and elapsed playback time. Han characters use a conservative duration weight, and a phrase cannot complete before synthesis finishes. Phrase completion is confirmed by successful player exit.
- Chinese sentence punctuation creates phrase boundaries without requiring whitespace. Transcript spacing mirrors the source text so Chinese offsets remain aligned.
- `<skiptts>` spans are never spoken or highlighted. Their tags are removed from displayed Markdown while their content remains visible.
- Sending user input cancels the current run and preserves completed highlights. Session, branch, and compaction changes still clear them.
- Fenced code and Markdown noise are removed. Parenthetical words remain, but literal parentheses are removed so StepFun does not treat them as instructions.
- Replies over 8,000 eligible Unicode code points speak the eligible prefix and skip the tail. Skipped spans and fenced code do not consume the speech budget. A separate 32,000-code-point raw retention cap bounds reconciliation data without stopping speech filtering.
- One speech job is active. Queued messages wait for the active job to finish.
- Branch changes and session invalidation cancel active speech and clear the queue.
- `/tts off` and `/tts stop` cancel active speech and clear the queue.
- A failed phrase stops the rest of its message, is reported, and does not discard later messages.
- Stop, input cancellation, agent abort, and agent failure preserve deduplication state so late final events cannot replay canceled speech.
- Message identity uses object identity, response ID, or persisted entry ID. Timestamp alone is not treated as identity.
- Every await boundary checks request generation and branch identity.
- Settings writes are serialized, atomic, and mode `0600`.
- Missing settings use defaults and may be created by an explicit change. Malformed or unreadable settings fail closed and are never overwritten.
- Status keeps enabled state, eligibility, activity, queue depth, last outcome, authentication, settings health, voice, player command, and settings path as separate facts.
- Voice selection saves only. Preview is explicit and never cancels active speech without confirmation.
- Stopping idle speech does not fabricate a cancellation outcome.

## Tradeoffs

- Phrase-level SSE synthesis starts audio before the full message is complete at the cost of more requests and small gaps between phrases.
- A FIFO queue preserves every output message at the cost of latency and possible backlog.
- Raw PCM stdin playback avoids temporary audio files and exposes exact audio duration, but requires a pipe-capable player configured for signed 16-bit little-endian, 24 kHz, mono input.
- Green-word timing uses grapheme weights and punctuation pauses within a phrase because StepFun does not return word timestamps. Requests containing Han characters select StepFun's documented `zh` language option.
- The seven official voices are a static catalog. Cloned voice IDs can still be entered directly.
- Settings parsing is strict for known fields. This can reject a hand-edited file that the old parser partially accepted, but it prevents silent data loss.
- The settings menu uses the host's built-in dialogs instead of a custom TUI component, keeping the package dependency-free and the interaction testable.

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
- The assistant message turns heard words green progressively, wraps to the terminal width, and never styles thinking, tool-call, or user content.
- Chinese highlighting emits valid isolated code spans without literal backticks, and completed highlights survive input and newer assistant messages.
- Chinese sentences split incrementally, and streaming timing never completes a phrase before synthesis finishes.
- `<skiptts>` instruction injection, streaming filters, final normalization, display tag removal, and highlight exclusion are covered.
- Text selection, chunking, settings, HTTP mapping, player lifecycle, cancellation, staleness, missing-player guidance, and privacy remain covered.
- Structured status, malformed-settings preservation, command result wording, menu looping, current-voice markers, custom voice input, confirmed preview interruption, and idle stop behavior are covered at the command boundary.
- A real `step install` smoke test installs the package into an isolated home and agent directory, then the real Step loader registers `/tts` without network access.
+ A real install-wrapper smoke test installs the package into an isolated home and agent directory, then the real Step loader registers `/tts` without network access.
- A live TUI smoke test resolves Step provider OAuth through a real Step Code context, exercises `/tts settings`, synthesizes multiple output messages with `stepaudio-3-tts`, and completes default `ffplay` playback in order.
- Stop before the first phrase, stop followed by a late final event, aborted and failed runs, and preview during pending auto-speech are covered.
- A late final for a stopped message cannot bind to a newer stream, including when the stopped message produced no streamed text.
- Timestamp collisions do not merge distinct messages, and duplicate finals can promote identity after late persistence without replaying speech.
- Excluded content beyond the raw retention cap does not suppress later visible speech, and the eligible speech limit reports truncation accurately.
- Mid-run enable waits for the next run, while mid-run disable cancels immediately.
- Transient pre-audio failures, including clean SSE EOF, retry with bounded backoff. Failures after audio starts never retry.
- The install wrapper accepts only Step Code 0.3.1, forwards installer arguments, and never invokes installation on a mismatch.
- The real Step loader accepts 0.3.1 and rejects an overridden unsupported version before `/tts` registers.
