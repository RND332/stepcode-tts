# Step Code TTS

Step Code TTS is a native pi package that reads eligible assistant text aloud with StepFun `stepaudio-3-tts`, starting phrase by phrase while the model streams. It supports only Step Code 0.3.1. Auto-speech is off by default and runs only in the local TUI.

## Commands

```text
/tts settings
/tts status
/tts on
/tts off
/tts stop
/tts test [phrase]
/tts voice [id]
/tts help
```

`/tts settings` opens a menu for auto-speech, voice selection, explicit voice preview, playback status, and recovery details. `/tts status` reports enabled state, eligibility, activity, queue depth, last outcome, authentication, settings health, voice, player command, and the settings file path.

Voice selection only saves the choice. Use `/tts test` or the menu's preview action to hear it. If speech is already active, a preview asks before stopping current speech. `/tts stop` reports whether anything was stopped and how many queued phrases were cleared.

Missing settings use defaults. Malformed or unreadable settings fail closed with guidance and are not overwritten. Fix or remove the file reported by `/tts status`, then run `/tts status` again.

The extension uses assistant text deltas from the active session branch to build phrases from eligible assistant text, including intermediate and final text. It ignores tool calls, tool results, thinking, reasoning, user messages, system messages, and host metadata. Phrases are queued and spoken in order. Spoken words turn green progressively in the assistant message as they are read. The extension sends SSE speech requests to StepFun and plays raw PCM audio through a configurable local player. It uses Step Code's resolved Step provider auth when available and falls back to `STEPFUN_API_KEY`. Credentials are never written to settings or logs.

Before each agent run with auto-speech enabled, the extension adds a system instruction asking the model to wrap literal content that should not be spoken in `<skiptts>...</skiptts>`. File paths, URLs, shell commands, and code identifiers are examples. The tags are hidden in the TUI, their content stays visible, and tagged spans are excluded from speech and highlighting. Completed spoken messages stay green after the next message is sent.

Auto-speech eligibility is latched at agent start. Enabling it mid-run starts with the next run. `/tts stop` cancels the current message through its final event, so a late final event cannot replay canceled speech. The 8,000-code-point speech limit applies to eligible speech text. Skipped spans and fenced code do not consume that budget.

## Model

The extension uses StepFun `stepaudio-3-tts`. Step Plan requests go to `https://api.stepfun.ai/step_plan/v1/audio/speech`; pay-as-you-go requests go to `https://api.stepfun.ai/v1/audio/speech`. Official references:

- https://platform.stepfun.ai/docs/en/guides/models/stepaudio-3-tts
- https://platform.stepfun.ai/docs/en/api-reference/audio/create-audio
- https://platform.stepfun.ai/docs/en/guides/developer/tts

Requests containing Han characters set the documented `language` option to `zh`. English requests keep the API default.

## Install and try

Install FFmpeg so `ffplay` is on `PATH`. The default player pipes raw PCM data to `ffplay`, and speech also requires a working local audio output such as PipeWire, PulseAudio, or ALSA. To use another player, set `player.command` and `player.args` in `stepcode-tts.json`.

```bash
# Optional when Step Code already has Step provider auth.
export STEPFUN_API_KEY="your-key"
bash "$(pwd)/packages/stepcode-tts/install.sh"
```

Run the install command from the repository root. From inside `packages/stepcode-tts`, use `bash ./install.sh` instead. The wrapper checks that `step --version` is exactly 0.3.1, then installs from an absolute source path. Local packages load from that path without copying, so keep the checkout stable and reinstall if it moves. See the [package README](packages/stepcode-tts/README.md) for the tarball warning and one-run entry-file trial.

This is an executable native pi package. Desktop ZIP import cannot load it, so use the CLI install wrapper. A direct `step install` bypasses the install-time version check, but the extension still refuses to load on an unsupported Step Code version.

Start a new Step Code conversation, then run:

```text
/tts test Step Code speech is ready.
/tts on
```

Expected result: the test phrase is spoken by the local player. With auto-speech enabled, eligible assistant text is spoken phrase by phrase as it streams. `/tts stop` cancels current speech and clears queued output.

## Development

This project uses the same pstack and `poteto-mode` setup as `stepcode-reply-predictor`.

```bash
python3 scripts/check-pstack.py
cd packages/stepcode-tts
npm test
```
