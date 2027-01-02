# Product gaps requiring review

Status: partially resolved. Updated 2027-01-02.

These are product-policy decisions, not known code defects. Code defects found in the same review were fixed separately.

Items 1, 2, and 3 are resolved in the current working tree. Item 4 remains open because it needs a host API change.

## 1. Reply limit basis and warning semantics, resolved

Previous behavior counted all raw reply content toward the 8,000-code-point limit, including `<skiptts>` spans and fenced code. A separate cap also bounded eligible transcript text. A large skipped block could therefore suppress an otherwise short visible reply. The warning said the eligible prefix would be spoken, even when no eligible phrase remained.

Decision:

- The 8,000-code-point speech limit applies to normalized eligible speech.
- Raw reply retention has a separate 32,000-code-point cap used only for final-message reconciliation.
- Excluded content does not consume the speech budget, and filtering continues after the raw retention cap.
- The warning states that speech stopped at the eligible text limit and that the rest was not spoken.

## 2. Supported Step Code host range, resolved

Decision:

- Support only Step Code 0.3.1 at launch.
- Use `install.sh` as the canonical installer. It checks `step --version` before running `step install`.
- Check `STEPCODE_VERSION` when the extension loads. Any other product version fails before `/tts` registers, including when someone bypasses the installer with `step install` or `step -e`.
- Keep `peerDependencies` as `"*"`. Step Code supplies `@step-harness/coding-agent` at runtime. Its package version, currently 0.84.4, is separate from the Step Code product version, 0.3.1.

Step's local installer has no package compatibility hook. It can still persist a direct `step install` on an unsupported host, but TTS refuses to load there.

## 3. Mid-stream enable eligibility, resolved

Previous behavior made enabling auto-speech during a stream depend on phrase timing. A later phrase could speak only the suffix, while final-message fallback could speak the whole message. The `<skiptts>` instruction was also added only at the next agent start.

Decision:

- Auto-speech eligibility is latched at `agent_start`.
- Enabling auto-speech mid-run starts with the next run.
- Disabling auto-speech mid-run cancels current and queued speech immediately.
- The current run does not receive the `<skiptts>` instruction retroactively. The next run receives it through `before_agent_start`.

## 4. Identical-message highlight ambiguity

Product question:

If the assistant says the same thing twice, is it acceptable for TTS to leave both copies unhighlighted when only one has been spoken, or must we fix this before launch?

Example:

The assistant says "Done." before a tool call and "Done." again afterward. TTS reads the first message but not the second. Step Code currently gives TTS no reliable way to tell the two messages apart, so both stay uncolored. The safe alternative is to leave them alone rather than mark the unheard message as spoken.

Decision options:

- Accept this for launch. Duplicate identical messages stay uncolored.
- Treat accurate highlighting as a launch requirement and ask the Step Code host owner to support it.

Default until a decision is made:

- Keep both duplicate messages uncolored.
