import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Optional integration test against the actual installed Pi loader, without starting
// a model request, using the real microphone, or changing the user's agent directory.
const piRoot = process.env.PI_VOICE_PI_ROOT;
test('Pi loader and terminal-input integration', { skip: !piRoot && 'Set PI_VOICE_PI_ROOT to the installed Pi package directory' }, async (t) => {
  const { loadExtensions } = await import(`${piRoot}/dist/core/extensions/loader.js`);
  const root = mkdtempSync(join(tmpdir(), 'pi-voice-harness-'));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldTerminal = process.env.TERM_PROGRAM;
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.TERM_PROGRAM = 'ghostty';
  const model = join(root, 'model.bin');
  const sox = join(root, 'sox');
  const whisper = join(root, 'whisper');
  const audioLog = join(root, 'audio-path');
  writeFileSync(model, 'mock');
  writeFileSync(sox, `#!${process.execPath}\nimport fs from 'node:fs';
    const audio = process.argv.at(-1);
    fs.writeFileSync(audio, Buffer.alloc(32044));
    process.on('SIGINT', () => process.exit(0));
    fs.writeFileSync(${JSON.stringify(audioLog)}, audio);
    setInterval(() => {}, 1000);
  `, { mode: 0o700 });
  writeFileSync(whisper, `#!${process.execPath}\nimport fs from 'node:fs';
    setTimeout(() => fs.writeFileSync(process.argv[process.argv.indexOf('-of') + 1] + '.txt', 'dictated text'), 200);
  `, { mode: 0o700 });
  writeFileSync(join(root, 'voice.json'), JSON.stringify({
    soxBin: sox, whisperBin: whisper, modelPath: model, language: 'auto', holdMs: 100,
    maxSeconds: 2, transcriptionTimeoutSeconds: 3,
  }));
  const result = await loadExtensions([fileURLToPath(new URL('../extensions/voice/index.ts', import.meta.url))], root);
  assert.deepEqual(result.errors, []);
  const extension = result.extensions[0];
  let input;
  let text = '';
  let cursorOffset;
  let status = '';
  let focused = true;
  const editor = {
    getCursor() {
      const before = text.slice(0, cursorOffset ?? text.length).split('\n');
      return { line: before.length - 1, col: before.at(-1).length };
    },
  };
  let factory = () => editor;
  const output = [];
  const notices = [];
  const tui = {
    terminal: { kittyProtocolActive: true, write(data) { output.push(data); } },
    getFocusedComponent() { return focused ? editor : {}; },
  };
  const ctx = {
    mode: 'tui', isIdle: () => true,
    ui: {
      getEditorComponent: () => factory,
      setEditorComponent(f) { factory = f; f?.(tui, {}, {}); },
      getEditorText: () => text,
      pasteToEditor(value) {
        const offset = cursorOffset ?? text.length;
        text = text.slice(0, offset) + value + text.slice(offset);
        if (cursorOffset !== undefined) cursorOffset += value.length;
      },
      setStatus(_key, value) { status = value ?? ''; },
      notify(message) { notices.push(message); },
      onTerminalInput(listener) { input = listener; return () => { input = undefined; }; },
    },
  };
  const emit = async (event) => {
    for (const handler of [...(extension.handlers.get(event) ?? [])]) await handler({}, ctx);
  };
  const until = async (predicate) => {
    const deadline = Date.now() + 6000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out; status=${status}; notices=${notices.join(';')}`);
      await sleep(10);
    }
  };
  try {
    await emit('session_start');
    assert.ok(output.some(value => value.includes('\x1b[=8;2u')));
    await t.test('short Space tap inserts one ordinary space', () => {
      assert.equal(input('\x1b[32;1:1u')?.consume, true);
      assert.equal(text, '');
      assert.equal(input('\x1b[32;1:3u')?.consume, true);
      assert.equal(text, ' ');
      assert.equal(existsSync(audioLog), false);
    });
    await t.test('Space tap works in nonempty drafts and paste bypasses interception', () => {
      text = 'existing draft';
      assert.equal(input('\x1b[32;1:1u')?.consume, true);
      input('\x1b[32;1:3u');
      assert.equal(text, 'existing draft ');
      assert.equal(input('\x1b[200~ \x1b[201~'), undefined);
    });
    await t.test('a fast Space + character chord preserves the space', () => {
      text = '';
      input('\x1b[32;1:1u');
      assert.equal(input('x'), undefined);
      assert.equal(text, ' ');
      input('\x1b[32;1:3u');
    });
    await t.test('focus loss cancels an armed hold', async () => {
      text = '';
      input('\x1b[32;1:1u');
      input('\x1b[O');
      await sleep(150);
      assert.equal(existsSync(audioLog), false);
      assert.equal(text, '');
    });
    await t.test('hold and release transcribes into an untouched editor', async () => {
      input('\x1b[32;1:1u');
      await until(() => existsSync(audioLog));
      assert.equal(input('\x1b[32;1:2u')?.consume, true);
      input('\x1b[32;1:3u');
      await until(() => text === 'dictated text');
      await until(() => status.includes('hold Space'));
    });
    await t.test('successive holds continue a nonempty prompt with spacing', async () => {
      for (let i = 0; i < 2; i++) {
        rmSync(audioLog);
        const previous = text;
        input('\x1b[32;1:1u');
        await until(() => existsSync(audioLog));
        input('\x1b[32;1:3u');
        await until(() => text === previous + ' dictated text');
        await until(() => status.includes('hold Space'));
      }
    });
    await t.test('dictation inserts at the cursor without replacing surrounding draft', async () => {
      rmSync(audioLog);
      text = 'before after'; cursorOffset = 6;
      input('\x1b[32;1:1u');
      await until(() => existsSync(audioLog));
      input('\x1b[32;1:3u');
      await until(() => text === 'before dictated text after');
      await until(() => status.includes('hold Space'));
      cursorOffset = undefined;
    });
    await t.test('editing while transcribing preserves draft and holds transcript for explicit insertion', async () => {
      rmSync(audioLog);
      text = '';
      input('\x1b[32;1:1u');
      await until(() => existsSync(audioLog));
      input('\x1b[32;1:3u');
      await until(() => status.includes('transcribing'));
      input('x'); text = 'my draft';
      await until(() => notices.some(value => value.includes('held in memory')));
      await until(() => status.includes('hold Space'));
      assert.equal(text, 'my draft');
      await extension.commands.get('voice').handler('insert', ctx);
      assert.equal(text, 'my draft dictated text');
    });
    await t.test('cursor movement without a key event also holds the transcript', async () => {
      rmSync(audioLog);
      text = 'keep this thought';
      const previousNotices = notices.length;
      input('\x1b[32;1:1u');
      await until(() => existsSync(audioLog));
      input('\x1b[32;1:3u');
      await until(() => status.includes('transcribing'));
      cursorOffset = 0;
      await until(() => notices.slice(previousNotices).some(value => value.includes('held in memory')));
      await until(() => status.includes('hold Space'));
      assert.equal(text, 'keep this thought');
      cursorOffset = undefined;
    });
    await t.test('Space is not intercepted outside main editor focus', () => {
      text = ''; focused = false;
      assert.equal(input('\x1b[32;1:1u'), undefined);
      focused = true;
    });
    await t.test('legacy Space passes through without unsafe hold detection', () => {
      assert.equal(input(' '), undefined);
    });
    await t.test('shutdown during recording cancels the pipeline and deletes audio', async () => {
      rmSync(audioLog);
      text = '';
      input('\x1b[32;1:1u');
      await until(() => existsSync(audioLog));
      await emit('session_shutdown');
      assert.equal(input, undefined);
      assert.equal(text, '');
    });
    assert.equal(notices.some(value => value.includes('failed')), false);
  } finally {
    await emit('session_shutdown');
    assert.equal(input, undefined);
    assert.ok(output.some(value => value.includes('\x1b[=8;3u')));
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldTerminal === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = oldTerminal;
    rmSync(root, { recursive: true, force: true });
  }
});
