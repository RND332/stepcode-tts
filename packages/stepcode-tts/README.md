# Step Code TTS

Step Code TTS is a native pi package for Step Code 0.3.1. It speaks eligible assistant text with StepFun `stepaudio-3-tts`. Auto-speech is off by default and runs only in the local TUI.

## Requirements

- Use Step Code 0.3.1 exactly and Node.js `>=22.19.0`. The install wrapper rejects other Step Code versions. The extension also refuses to load on an unsupported version.
- Install FFmpeg with `ffplay` and confirm `command -v ffplay` succeeds. The default player pipes signed 16-bit little-endian, 24 kHz, mono PCM to `ffplay`.
- Provide a working local audio output through PipeWire, PulseAudio, or ALSA. A headless session without audio output cannot play speech.
- Sign in with `step login` or configure Step provider auth. When provider auth is unavailable, set `STEPFUN_API_KEY` in the environment used to launch Step Code. `/tts status` reports authentication state. Never put the key in `stepcode-tts.json`.

## Install from source

This directory is a native pi package. Its `package.json` declares `src/index.ts` under `pi.extensions`; it does not use `step.plugin.json`. Desktop ZIP import cannot load executable pi extensions, so use the CLI install wrapper.

From the repository root:

```bash
bash "$(pwd)/packages/stepcode-tts/install.sh"
```

From inside `packages/stepcode-tts`:

```bash
bash ./install.sh
```

The wrapper checks that `step --version` is exactly `0.3.1`, then passes an absolute source path to `step install`. Step stores local package sources as resolved absolute paths and loads them without copying. Install from a stable checkout, not a temporary directory. Do not move or delete the checkout after installation. If it moves, install again from the new absolute path.

Use the wrapper for install-time rejection. A direct `step install` bypasses that check because Step's local installer does not run package compatibility hooks. The extension still checks `STEPCODE_VERSION` when it loads and refuses every version except 0.3.1.

## Transport tarballs

`npm pack` creates a `.tgz` for source transport and inspection. Do not pass that `.tgz` to `step install`. Step treats a local file as one extension file, not as an archive. Extract the tarball and install the extracted package directory by its stable absolute path.

```bash
mkdir -p /absolute/stable/stepcode-tts
tar -xzf /absolute/path/to/rnd332-stepcode-tts-0.1.3.tgz -C /absolute/stable/stepcode-tts --strip-components=1
bash /absolute/stable/stepcode-tts/install.sh
```

## Try without installing

Load the entry file for one Step Code 0.3.1 run without adding the package to settings. The entry point performs the same version check as an installed package:

```bash
step --no-extensions -e /absolute/path/to/RND332/stepcode-tts/packages/stepcode-tts/src/index.ts
```

In that TUI session, run:

```text
/tts test Step Code speech is ready.
/tts status
/tts on
```

The test phrase should play through the local player. With auto-speech enabled, eligible assistant text is spoken phrase by phrase as it streams. `/tts stop` cancels current speech and clears queued output.

## Player configuration

The default settings work with FFmpeg and local audio output. To use another player, set `player.command` and `player.args` in `stepcode-tts.json`. `/tts status` reports the settings path and effective player command. The player must accept raw PCM on stdin.
