import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { LocalVoice, validateConfig, type VoiceConfig } from "../extensions/voice/local.ts";
import { spaceEvent } from "../extensions/voice/keys.ts";
import { spacedTranscript } from "../extensions/voice/draft.ts";

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for voice state");
    await sleep(10);
  }
}

function fixture(options: { recorderFails?: boolean; transcriberFails?: boolean; slow?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-voice-test-"));
  const sox = join(root, "sox");
  const whisper = join(root, "whisper");
  const model = join(root, "model.bin");
  const log = join(root, "audio-path");
  writeFileSync(model, "mock model");
  writeFileSync(sox, `#!${process.execPath}\nimport fs from 'node:fs';
    if (${!!options.recorderFails}) process.exit(2);
    const path = process.argv.at(-1);
    fs.writeFileSync(path, Buffer.alloc(32044));
    process.on('SIGINT', () => process.exit(0));
    fs.writeFileSync(${JSON.stringify(log)}, path);
    setInterval(() => {}, 1000);
  `, { mode: 0o700 });
  writeFileSync(whisper, `#!${process.execPath}\nimport fs from 'node:fs';
    if (${!!options.transcriberFails}) process.exit(2);
    if (${!!options.slow}) setInterval(() => {}, 1000);
    else {
      const output = process.argv[process.argv.indexOf('-of') + 1];
      fs.writeFileSync(output + '.txt', '  local transcript  \\n');
    }
  `, { mode: 0o700 });
  const config: VoiceConfig = {
    soxBin: sox, whisperBin: whisper, modelPath: model, language: "auto", holdMs: 250,
    maxSeconds: 2, transcriptionTimeoutSeconds: 1,
  };
  const texts: string[] = [];
  const errors: string[] = [];
  const voice = new LocalVoice(config, { state() {}, text(t) { texts.push(t); }, error(e) { errors.push(e); } });
  return {
    root, config, voice, texts, errors,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
    assertAudioDeleted() {
      if (existsSync(log)) assert.equal(existsSync(dirname(readFileSync(log, "utf8"))), false);
    },
    audioDir() { return dirname(readFileSync(log, "utf8")); },
  };
}

test("Space parser distinguishes press, repeat, release and ignores modified/pasted input", () => {
  assert.deepEqual(spaceEvent(" "), { type: "press", encoded: false });
  assert.deepEqual(spaceEvent("\x1b[32u"), { type: "press", encoded: true });
  for (const [id, type] of [[1, "press"], [2, "repeat"], [3, "release"]] as const) {
    assert.equal(spaceEvent(`\x1b[32;1:${id}u`)?.type, type);
  }
  for (const input of ["\x1b[32;3u", "\x1b[32;5:1u", "\x1b[200~ \x1b[201~", "  ", "x", "\x1b[32;1:3ux"]) {
    assert.equal(spaceEvent(input), undefined);
  }
});

test("transcript spacing preserves whitespace, punctuation and cursor context", () => {
  assert.equal(spacedTranscript("next thought", "previous", { line: 0, col: 8 }), " next thought");
  assert.equal(spacedTranscript("next thought", "previous ", { line: 0, col: 9 }), "next thought");
  assert.equal(spacedTranscript("word", "before after", { line: 0, col: 6 }), " word");
  assert.equal(spacedTranscript("word", "beforeafter", { line: 0, col: 6 }), " word ");
  assert.equal(spacedTranscript("word", "before)", { line: 0, col: 6 }), " word");
  assert.equal(spacedTranscript("word", "()", { line: 0, col: 1 }), "word");
  assert.equal(spacedTranscript(", actually", "before", { line: 0, col: 6 }), ", actually");
  assert.equal(spacedTranscript("word", "line one\nsecond", { line: 1, col: 6 }), " word");
  assert.equal(spacedTranscript("word", "" , { line: 0, col: 0 }), "word");
  assert.equal(spacedTranscript("word", "custom editor"), "word");
});

test("configuration rejects invalid limits", () => {
  const f = fixture();
  try {
    assert.equal(validateConfig(f.config), f.config);
    for (const c of [null, {}, { ...f.config, holdMs: 0 }, { ...f.config, maxSeconds: Infinity }, { ...f.config, modelPath: "" }]) {
      assert.throws(() => validateConfig(c));
    }
  } finally { f.cleanup(); }
});

test("local pipeline inserts trimmed text and removes private audio", async () => {
  const f = fixture();
  try {
    f.voice.start();
    await until(() => f.voice.state === "recording" && existsSync(join(f.root, "audio-path")));
    assert.equal(statSync(f.audioDir()).mode & 0o777, 0o700);
    f.voice.stop();
    f.voice.stop(); // idempotent
    await until(() => f.voice.state === "idle");
    assert.deepEqual(f.texts, ["local transcript"]);
    assert.deepEqual(f.errors, []);
    f.assertAudioDeleted();
  } finally { await f.voice.cancel(); f.cleanup(); }
});

test("cancel before microphone startup never transcribes", async () => {
  const f = fixture();
  try {
    f.voice.start();
    await f.voice.cancel();
    assert.equal(f.voice.state, "idle");
    assert.deepEqual(f.texts, []);
    f.assertAudioDeleted();
  } finally { f.cleanup(); }
});

test("cancellation while recording removes audio", async () => {
  const f = fixture();
  try {
    f.voice.start();
    await until(() => existsSync(join(f.root, "audio-path")));
    await f.voice.cancel();
    assert.deepEqual(f.texts, []);
    assert.deepEqual(f.errors, []);
    f.assertAudioDeleted();
  } finally { await f.voice.cancel(); f.cleanup(); }
});

test("cancellation while transcribing terminates child and removes audio", async () => {
  const f = fixture({ slow: true });
  try {
    f.voice.start();
    await until(() => existsSync(join(f.root, "audio-path")));
    f.voice.stop();
    await until(() => f.voice.state === "transcribing");
    await f.voice.cancel();
    assert.deepEqual(f.texts, []);
    assert.deepEqual(f.errors, []);
    f.assertAudioDeleted();
  } finally { await f.voice.cancel(); f.cleanup(); }
});

for (const options of [{ recorderFails: true }, { transcriberFails: true }, { slow: true }]) {
  test(`pipeline failure is reported and cleaned up: ${JSON.stringify(options)}`, async () => {
    const f = fixture(options);
    try {
      f.voice.start();
      if (!options.recorderFails) {
        await until(() => existsSync(join(f.root, "audio-path")));
        f.voice.stop();
      }
      await until(() => f.voice.state === "idle");
      assert.equal(f.errors.length, 1);
      assert.deepEqual(f.texts, []);
      f.assertAudioDeleted();
    } finally { await f.voice.cancel(); f.cleanup(); }
  });
}

test("maximum recording duration stops automatically", async () => {
  const f = fixture();
  f.config.maxSeconds = 1;
  try {
    f.voice.start();
    await until(() => f.voice.state === "idle");
    assert.deepEqual(f.texts, ["local transcript"]);
    f.assertAudioDeleted();
  } finally { await f.voice.cancel(); f.cleanup(); }
});

test("missing model fails before recording starts", () => {
  const f = fixture();
  try {
    rmSync(f.config.modelPath);
    assert.throws(() => f.voice.start());
    assert.equal(f.voice.state, "idle");
    assert.equal(existsSync(join(f.root, "audio-path")), false);
  } finally { f.cleanup(); }
});
