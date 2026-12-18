import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface VoiceConfig {
  soxBin: string;
  whisperBin: string;
  modelPath: string;
  language: string;
  holdMs: number;
  maxSeconds: number;
  transcriptionTimeoutSeconds: number;
}

export function validateConfig(value: unknown): VoiceConfig {
  const c = value as VoiceConfig;
  for (const key of ["soxBin", "whisperBin", "modelPath", "language"] as const) {
    if (!c || typeof c[key] !== "string" || !c[key].trim()) throw new Error(`Invalid voice setting: ${key}`);
  }
  for (const [key, min, max] of [
    ["holdMs", 100, 2000], ["maxSeconds", 1, 300], ["transcriptionTimeoutSeconds", 1, 600],
  ] as const) {
    if (!Number.isInteger(c[key]) || c[key] < min || c[key] > max) throw new Error(`Invalid voice setting: ${key}`);
  }
  return c;
}

export function checkDependencies(c: VoiceConfig): void {
  accessSync(c.soxBin, constants.X_OK);
  accessSync(c.whisperBin, constants.X_OK);
  accessSync(c.modelPath, constants.R_OK);
  if (!statSync(c.modelPath).isFile()) throw new Error("Whisper model path is not a file");
}

type Result = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
class Process {
  child: ChildProcess;
  done: Promise<Result>;
  ready: Promise<void>;
  exited = false;
  private killing?: Promise<Result>;

  constructor(binary: string, args: string[], cwd: string) {
    // No shell, network client, inherited stdin, or transcript/audio logs.
    this.child = spawn(binary, args, { cwd, stdio: "ignore" });
    let error: Error | undefined;
    this.done = new Promise((resolve) => {
      this.child.once("error", (e) => { error = e; });
      this.child.once("close", (code, signal) => {
        this.exited = true;
        resolve({ code, signal, error });
      });
    });
    this.ready = new Promise((resolve, reject) => {
      this.child.once("spawn", resolve);
      this.child.once("error", reject);
    });
  }

  stop(signal: NodeJS.Signals): Promise<Result> {
    if (this.exited) return this.done;
    if (this.killing) return this.killing;
    this.killing = (async () => {
      try { await this.ready; } catch { return this.done; }
      if (!this.exited) this.child.kill(signal);
      const timer = setTimeout(() => { if (!this.exited) this.child.kill("SIGKILL"); }, 1500);
      try { return await this.done; } finally { clearTimeout(timer); }
    })();
    return this.killing;
  }
}

interface Job {
  dir: string;
  stop: () => void;
  stopped: Promise<void>;
  cancelled: boolean;
  recorder?: Process;
  transcriber?: Process;
  task?: Promise<void>;
}

export type VoiceState = "idle" | "starting" | "recording" | "transcribing" | "cancelling";
export interface VoiceCallbacks {
  state: (state: VoiceState) => void;
  text: (text: string) => void;
  error: (message: string) => void;
}

export class LocalVoice {
  state: VoiceState = "idle";
  private job?: Job;

  readonly config: VoiceConfig;
  private callbacks: VoiceCallbacks;

  constructor(config: VoiceConfig, callbacks: VoiceCallbacks) {
    this.config = config;
    this.callbacks = callbacks;
  }

  private setState(state: VoiceState): void {
    this.state = state;
    this.callbacks.state(state);
  }

  start(): void {
    if (this.job) return;
    checkDependencies(this.config);
    // mkdtemp creates a private (0700) directory; files are never placed in the repository.
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-"));
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const job: Job = { dir, stop, stopped, cancelled: false };
    this.job = job;
    this.setState("starting");
    job.task = Promise.resolve().then(() => this.run(job));
  }

  stop(): void { this.job?.stop(); }

  async cancel(): Promise<void> {
    const job = this.job;
    if (!job) return;
    job.cancelled = true;
    this.setState("cancelling");
    job.stop();
    // Unblock either recording or transcription. run() owns deletion and final state.
    void job.recorder?.stop("SIGTERM");
    void job.transcriber?.stop("SIGTERM");
    await job.task;
  }

  private async run(job: Job): Promise<void> {
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let transcriptionTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (job.cancelled) return;
      const wav = join(job.dir, "audio.wav");
      const output = join(job.dir, "transcript");
      job.recorder = new Process(this.config.soxBin, [
        "-q", "-d", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer", wav,
      ], job.dir);
      await job.recorder.ready;
      if (job.cancelled) return;
      this.setState("recording");
      maxTimer = setTimeout(job.stop, this.config.maxSeconds * 1000);
      await Promise.race([
        job.stopped,
        job.recorder.done.then(() => {
          if (!job.cancelled) throw new Error("Microphone recorder exited early. Check Ghostty microphone permission and audio input.");
        }),
      ]);
      clearTimeout(maxTimer);
      const result = await job.recorder.stop("SIGINT");
      if (job.cancelled) return;
      if (result.error || result.signal === "SIGKILL" ||
          !(result.code === 0 || result.code === 130 || result.signal === "SIGINT")) {
        throw new Error("Audio recording failed. Check microphone permissions and the default input device.");
      }
      if (statSync(wav).size <= 44) throw new Error("No microphone audio was recorded.");
      this.setState("transcribing");
      job.transcriber = new Process(this.config.whisperBin, [
        "-m", this.config.modelPath, "-f", wav, "-l", this.config.language,
        "-otxt", "-of", output, "-nt", "-np",
      ], job.dir);
      await job.transcriber.ready;
      let timedOut = false;
      transcriptionTimer = setTimeout(() => {
        timedOut = true;
        void job.transcriber?.stop("SIGTERM");
      }, this.config.transcriptionTimeoutSeconds * 1000);
      const transcribed = await job.transcriber.done;
      if (job.cancelled) return;
      if (timedOut) throw new Error("Local transcription timed out; try a smaller model or shorter recording.");
      if (transcribed.error || transcribed.code !== 0) throw new Error("Local whisper.cpp transcription failed. Check the model file and language setting.");
      const text = readFileSync(`${output}.txt`, "utf8").trim();
      if (text) this.callbacks.text(text);
      else this.callbacks.error("No speech detected.");
    } catch (e) {
      if (!job.cancelled) this.callbacks.error(e instanceof Error ? e.message : "Local voice input failed.");
    } finally {
      clearTimeout(maxTimer);
      clearTimeout(transcriptionTimer);
      await Promise.all([job.recorder?.stop("SIGTERM"), job.transcriber?.stop("SIGTERM")]);
      try { rmSync(job.dir, { recursive: true, force: true }); }
      catch { this.callbacks.error("Could not delete the private pi-voice temporary directory; remove it from the system temporary directory."); }
      if (this.job === job) this.job = undefined;
      this.setState("idle");
    }
  }
}
