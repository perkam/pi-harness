# Pi harness extensions

Extension source and tests live in this repository. System dependencies and
machine-specific deployment remain in `/Users/kacper/projects/nix-config`, in
`modules/home/pi/default.nix`.

Home Manager links `~/.pi/agent/extensions/voice` to this checkout's
`extensions/voice/` and generates `~/.pi/agent/voice.json`. Dependencies are
Nix-managed SoX and whisper.cpp. Once deployed, source edits here need only Pi
`/reload`, not a system rebuild. The feature is enabled by default on Darwin
workstations.

This is deliberately a **live development link**, not an immutable pinned
release. Uncommitted source edits also take effect on `/reload`; rollbacks of
Nix generations do not roll back extension code. Use Git here to manage code
versions. A missing checkout means the extension cannot load. For reproducible
production deployment, pin this repository as a Nix flake input instead.

Do not change generated JSON/global policy files or install dependencies using
Homebrew/global npm. Make dependency and deployment changes in nix-config.

## Layout

- `extensions/voice/` — offline push-to-talk extension
- `tests/` — core pipeline and Pi-loader integration tests
- `AGENTS.md` — repository workflow and safety instructions

## Local Pi voice input

## Setup

1. The Nix module provisions an approved, fixed-SHA256 multilingual Whisper
   **`base` GGML** model (about 142 MiB) in the Nix store. First-time Nix builds
   may download it; subsequent transcription works offline. The extension itself
   never downloads weights or calls a transcription API.
   You can override `modelPath` with another trusted local GGML model. This must
   not be a Transformers model directory or a llama.cpp GGUF file. Obtain explicit
   approval before changing to a model that requires another download.
2. Optionally configure Home Manager options, for example in the host's
   `home-manager.users.${username}` module:

   ```nix
   programs.pi-voice = {
     enable = true;
     modelPath = "/absolute/path/to/ggml-base.bin";
     language = "auto"; # or e.g. "en" / "pl"
     holdMs = 250;
     maxSeconds = 60;
     transcriptionTimeoutSeconds = 120;
   };
   ```

3. In nix-config, review the Home Manager changes and activate only with approval.
   `programs.pi-voice.sourceDir` defaults to `~/projects/pi-harness` (expanded using
   Home Manager's home directory). Clone this repository there before activation,
   or set `sourceDir` to a different absolute checkout path.
4. In Pi, run `/reload`, then `/voice status`. Check dependency readiness and
   Kitty protocol support. Grant Ghostty microphone access when macOS asks.

Model selection and its fixed-hash download belong to nix-config, not extension
code. The default model is pinned by content hash even though its download URL
uses the upstream `main` branch; an unexpected upstream change fails verification
rather than silently replacing weights.

## Controls

- **Hold Space** for 250 ms in the **idle main editor**, including a nonempty
  prompt. Wait for the `recording` indicator before speaking. Audio before that
  indicator is not kept. Repeat holds to continue the same thought.
- **Release Space** to stop and transcribe. The transcript is inserted at the
  cursor, not sent; the built-in editor adds separating spaces where needed.
- **Tap Space** to enter an ordinary space, in empty or nonempty prompts.
- **Escape / Ctrl+C** cancels active dictation. Switching focus away, opening an
  extension dialog, starting an agent run, or reloading also cancels it.
- **`/voice`** starts recording; run it again to stop. This is the fallback if
  hold/release reporting is unavailable.
- **`/voice status`** shows the local model/dependencies and whether encoded Space
  presses/releases have been observed. After a tap, both should report `true`.
- **`/voice off` / `/voice on`** disables/enables hold-to-talk for this session.
- **`/voice cancel`** cancels and clears a pending transcript.
- **`/voice insert`** explicitly inserts a transcript held in memory when the
  draft or cursor changed or the editor lost focus during transcription. It does
  not submit it. Custom editors without cursor access keep their own insertion
  behavior without automatic spacing.

Hold interception is enabled automatically only when `TERM_PROGRAM=ghostty`.
The extension adds Kitty flag 8 (all key events) to Pi's flags 1+2+4 and enables
focus reporting. It removes its modes on teardown and ordinary process exit.
Plain legacy Space input is never treated as a hold because release cannot be
reliably inferred. No macOS global keyboard listener is used.

After an external editor, suspend/resume, or a terminal multiplexer changes
keyboard modes, use `/voice on` to reapply reporting if needed. Live Ghostty
compatibility must be checked in the actual terminal; simulated protocol tests
alone do not establish that the terminal emits the required events. Another
extension that independently owns Kitty flag 8 or focus reporting may conflict.

## Privacy and failure behavior

- Recording and transcription use local child processes, without a shell or
  network API. Model loading is local; Metal is enabled through the Nix package.
- Audio and whisper output use a private `0700` temporary directory, deleted on
  success, error, cancellation, reload, or normal shutdown. Child processes are
  terminated, with SIGKILL escalation if necessary.
- SIGKILL, power loss, or a process crash can leave `pi-voice-*` directories in the
  OS temporary directory. Temporary files are not encrypted by this extension.
- Child stdout/stderr are discarded to avoid recording transcript text in logs.
  Diagnostics are therefore intentionally generic.
- Recording stops automatically at the configured maximum; transcription has a
  separate timeout. Speak only after the recording indicator appears, particularly
  when macOS is requesting microphone permission for the first time.
- Text is never automatically submitted, copied to the clipboard, or appended to
  session history. A pending transcript stays in memory until inserted, replaced
  by another recording, cancelled, or the session ends.
- Once **you submit** a transcript, it goes to Pi's configured model provider.
  A fully local conversation also requires a local coding model provider.

## Tests

Using the already Nix-managed Node.js (24+), with no npm install:

```sh
node --test tests/voice.test.ts
```

To additionally exercise Pi's real TypeScript loader with simulated UI/input:

```sh
PI_VOICE_PI_ROOT=/absolute/path/to/installed/pi-package \
  node --test tests/harness.test.mjs tests/voice.test.ts
```

The package path must contain `dist/core/extensions/loader.js`. Tests use mock
recording/transcription processes; they make no model requests, use no microphone,
and download no weights. Manually test hold/release, permission denial, focus loss,
Escape, and `/reload` in Ghostty after deployment. Confirm offline transcription
with networking disabled once the model has been provisioned.
