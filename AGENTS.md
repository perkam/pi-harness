# Pi harness development

## Repository boundaries

- This repository owns Pi extension TypeScript, tests, and usage documentation.
- `/Users/kacper/projects/nix-config` owns Nix packages, model provisioning,
  machine-specific configuration, and Home Manager deployment. Read its
  `AGENTS.md` before changing those things.
- Home Manager links the extension directory to this checkout. Edit source here;
  use Pi `/reload` to apply code changes after initial deployment. Do not edit
  generated `~/.pi/agent/voice.json` or global Pi instructions directly.
- The checkout is executable code loaded with Pi's permissions. Do not fetch or
  run untrusted extension dependencies. No imperative package installation.

## Privacy and correctness

- Voice capture and transcription must remain local, with no network/API fallback.
- Never submit a transcript automatically. Never overwrite an edited draft.
- Do not persist audio, transcripts, or credentials in Git, logs, or test fixtures.
- Keep audio temporary directories private; clean up on failure, cancellation,
  reload, and shutdown. Always bound recording and transcription duration.
- Obtain explicit approval before downloading model weights or activating Nix.
- Tests must not use a real microphone or make model requests without approval.
- Do not claim live Ghostty/microphone compatibility based only on simulated tests.

## Validation and commits

- Inspect Git status and preserve unrelated work before editing.
- Read relevant installed Pi documentation/examples before changing harness APIs.
- Run `node --test tests/voice.test.ts` (Node 24+) without installing npm packages.
- For Pi loader/UI integration tests, set `PI_VOICE_PI_ROOT` to the installed Pi
  package directory, then run `node --test tests/harness.test.mjs tests/voice.test.ts`.
- Test fixtures use mock local binaries; do not commit generated models or audio.
- Commit only with explicit authorization. Use focused commits with author name
  `bułka`, preserving configured email and committer identity:
  `git -c author.name='bułka' commit ...`.
- Stage explicit relevant paths only. Never change persistent Git identities,
  rewrite commits, push, or activate configuration without explicit approval.
