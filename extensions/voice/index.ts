import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TUI, type Component } from "@earendil-works/pi-tui";
import { LocalVoice, checkDependencies, validateConfig, type VoiceConfig } from "./local.ts";
import { spaceEvent } from "./keys.ts";
import { spacedTranscript, type Cursor } from "./draft.ts";

export default function (pi: ExtensionAPI) {
  let teardown: (() => Promise<void>) | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const configPath = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "voice.json");
    let config: VoiceConfig;
    try { config = validateConfig(JSON.parse(readFileSync(configPath, "utf8"))); }
    catch (e) {
      ctx.ui.notify(`Voice disabled: cannot read valid configuration at ${configPath}. ${String(e)}`, "warning");
      return;
    }

    let alive = true;
    let enabled = process.env.TERM_PROGRAM === "ghostty";
    let protocolOn = false;
    let tui: TUI | undefined;
    let editor: (Component & { getCursor?: () => Cursor }) | undefined;
    let held = false;
    let arming: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    let recordingRevision = 0;
    let recordingDraft = "";
    let recordingCursor: string | undefined;
    let pendingText = "";
    let sawPress = false;
    let sawRelease = false;
    const focused = () => tui?.getFocusedComponent() === editor && editor !== undefined;
    const cursorSnapshot = () => JSON.stringify(editor?.getCursor?.());
    const snapshotDraft = () => {
      recordingRevision = revision;
      recordingDraft = ctx.ui.getEditorText();
      recordingCursor = cursorSnapshot();
    };
    const pasteTranscript = (text: string) => {
      ctx.ui.pasteToEditor(spacedTranscript(text, ctx.ui.getEditorText(), editor?.getCursor?.()));
    };
    const status = (text?: string) => { if (alive) ctx.ui.setStatus("local-voice", text); };
    const notice = (text: string, level: "info" | "warning" | "error" = "info") => {
      if (alive) ctx.ui.notify(text, level);
    };
    const voice = new LocalVoice(config, {
      state(state) {
        if (state === "idle") status(enabled ? "Voice: hold Space to continue dictation" : undefined);
        else status(`Voice: ${state}${state === "recording" ? " ● — release Space; Esc cancels" : " — Esc cancels"}`);
      },
      text(text) {
        if (!alive) return;
        if (focused() && ctx.isIdle() && revision === recordingRevision &&
            ctx.ui.getEditorText() === recordingDraft && cursorSnapshot() === recordingCursor) {
          pasteTranscript(text);
        } else {
          pendingText = text;
          notice("Voice transcript held in memory: editor changed or lost focus. Use /voice insert to insert it.");
        }
      },
      error(message) { notice(message, "error"); },
    });
    const clearArming = () => { clearTimeout(arming); arming = undefined; };
    const cancel = () => {
      clearArming();
      held = false;
      void voice.cancel();
    };
    const start = () => {
      if (!ctx.isIdle()) { notice("Voice requires an idle agent.", "warning"); return; }
      pendingText = "";
      snapshotDraft();
      try { voice.start(); }
      catch (e) { notice(`Cannot start local voice: ${String(e)}. Check /voice status.`, "error"); }
    };
    const enableProtocol = () => {
      if (!enabled || !tui?.terminal.kittyProtocolActive || protocolOn) return;
      // Pi 1.5 enables Kitty flags 1+2+4. Flag 8 is also needed for text-key
      // press/release events. Add it without pushing another protocol stack frame.
      tui.terminal.write("\x1b[=8;2u\x1b[?1004h");
      protocolOn = true;
    };
    const disableProtocol = () => {
      if (protocolOn) tui?.terminal.write("\x1b[=8;3u\x1b[?1004l");
      protocolOn = false;
    };
    const previousFactory = ctx.ui.getEditorComponent();
    const factory: NonNullable<typeof previousFactory> = (ui, theme, kb) => {
      tui = ui;
      const component = previousFactory?.(ui, theme, kb) ?? new CustomEditor(ui, theme, kb);
      editor = component;
      return component;
    };
    ctx.ui.setEditorComponent(factory);
    enableProtocol();
    // Negotiation can complete after session_start. Also handles ordinary terminal
    // suspend/resume when its protocol-active state changes.
    const monitor = setInterval(() => {
      if (!tui?.terminal.kittyProtocolActive) protocolOn = false;
      enableProtocol();
      if ((arming || voice.state !== "idle") && (!focused() || !ctx.isIdle())) cancel();
    }, 100);

    const unsubscribe = ctx.ui.onTerminalInput((data) => {
      if (!alive) return;
      if (data === "\x1b[O") { cancel(); return { consume: true }; }
      if (data === "\x1b[I") return { consume: true };
      const space = spaceEvent(data);
      if (space?.encoded && space.type === "press") sawPress = true;
      if (space?.type === "release") sawRelease = true;
      if (space?.type === "release" && held) {
        held = false;
        if (arming) {
          clearArming();
          if (focused() && ctx.isIdle()) ctx.ui.pasteToEditor(" ");
        } else if (voice.state === "starting" || voice.state === "recording") voice.stop();
        return { consume: true };
      }
      if (isKeyRelease(data)) return;
      if (matchesKey(data, "ctrl+z") || matchesKey(data, "ctrl+g")) {
        cancel();
        disableProtocol();
        return; // Preserve suspend/external-editor shortcuts.
      }
      if ((arming || voice.state !== "idle") &&
          (matchesKey(data, "escape") || matchesKey(data, "ctrl+c"))) {
        revision++;
        cancel();
        return { consume: true };
      }
      if (space && held) return { consume: true }; // Ignore auto-repeat.
      if (arming) {
        clearArming();
        held = false;
        ctx.ui.pasteToEditor(" "); // Preserve a fast Space + next-character chord.
      }
      if (enabled && protocolOn && focused() && ctx.isIdle() && voice.state === "idle" &&
          space?.encoded && space.type === "press") {
        held = true;
        arming = setTimeout(() => {
          arming = undefined;
          if (held && focused() && ctx.isIdle()) start();
        }, config.holdMs);
        return { consume: true };
      }
      revision++;
    });

    const removePromptListener = pi.on("ui_prompt_start", () => cancel());
    const removeAgentListener = pi.on("agent_start", () => cancel());
    const exitReset = () => disableProtocol();
    process.once("exit", exitReset);
    teardown = async () => {
      alive = false;
      clearInterval(monitor);
      clearArming();
      unsubscribe();
      removePromptListener();
      removeAgentListener();
      process.removeListener("exit", exitReset);
      disableProtocol();
      await voice.cancel();
      pendingText = "";
      ctx.ui.setStatus("local-voice", undefined);
      if (ctx.ui.getEditorComponent() === factory) ctx.ui.setEditorComponent(previousFactory);
    };

    commandHandler = async (args) => {
      const arg = args.trim();
      if (arg === "status") {
        let dependencies = "ready";
        try { checkDependencies(config); } catch (e) { dependencies = String(e); }
        notice(`Local voice: ${voice.state}; hold-Space ${enabled ? "on" : "off"}; Kitty ${tui?.terminal.kittyProtocolActive ? "active" : "inactive"}; encoded Space press/release observed: ${sawPress}/${sawRelease}. Model: ${config.modelPath}. Dependencies: ${dependencies}`);
      } else if (arg === "on") {
        enabled = true;
        disableProtocol(); enableProtocol();
        status("Voice: hold Space to continue dictation");
      } else if (arg === "off") {
        enabled = false; cancel(); disableProtocol(); status();
      } else if (arg === "cancel") {
        cancel(); pendingText = "";
      } else if (arg === "insert") {
        if (!pendingText) notice("No pending voice transcript.");
        else if (!ctx.isIdle() || voice.state !== "idle") notice("Wait until Pi and voice input are idle.", "warning");
        else { pasteTranscript(pendingText); pendingText = ""; }
      } else if (arg === "") {
        if (voice.state === "starting" || voice.state === "recording") {
          // Submitting the explicit stop command intentionally clears its own draft.
          snapshotDraft();
          voice.stop();
        } else if (voice.state === "idle") start();
        else notice("Voice is busy. Use Esc or /voice cancel to cancel.", "warning");
      } else notice("Usage: /voice [status|on|off|cancel|insert]");
    };
    status(enabled ? "Voice: hold Space to continue dictation" : undefined);
  });

  let commandHandler: ((args: string) => Promise<void>) | undefined;
  pi.registerCommand("voice", {
    description: "Local whisper.cpp dictation: toggle recording, or status/on/off/cancel/insert",
    handler: async (args, ctx) => {
      if (!commandHandler) ctx.ui.notify("Local voice is unavailable; check the configuration and use interactive Pi.", "warning");
      else await commandHandler(args);
    },
  });
  pi.on("session_shutdown", async () => {
    commandHandler = undefined;
    await teardown?.();
    teardown = undefined;
  });
}
