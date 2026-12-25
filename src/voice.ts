import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { fetchUv, NEWEST, uvEnv } from "./chrome.ts";
import { cacheDir } from "./config.ts";
import { assertReachable } from "./services.ts";

/** Speech to text on this computer, with Whisper. No recording is sent anywhere or kept. */
const WHISPER = "1.2.1";
export const SPEECH = {
  small: { repo: "Systran/faster-whisper-small", revision: "536b0662742c02347bc0e980a01041f333bce120", gb: 0.7 },
  large: { repo: "mobiuslabsgmbh/faster-whisper-large-v3-turbo", revision: "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf", gb: 1.9 },
} as const;
export type SpeechSize = keyof typeof SPEECH;

const windows = process.platform === "win32";
const home = () => join(cacheDir(), "voice");
const python = () => join(home(), "env", ...(windows ? ["Scripts", "python.exe"] : ["bin", "python"]));
const marker = (size: SpeechSize) => join(home(), `ready-${size}`);
const wanted = (size: SpeechSize) => `${WHISPER} ${NEWEST} ${SPEECH[size].revision}`;
const reads = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
export const voiceReady = (size: SpeechSize) => reads(marker(size)) === wanted(size) && existsSync(python());

/** Reads the length of a recording and its samples, and answers with one line of JSON. */
const HELPER = `import json, platform, struct, sys
import numpy as np
from faster_whisper import WhisperModel

repo, revision, folder, offline = sys.argv[1:5]


def load(device, kind):
    return WhisperModel(repo, device=device, compute_type=kind, download_root=folder, revision=revision, local_files_only=offline == "1")


def text(model, samples):
    parts, info = model.transcribe(samples, vad_filter=True, beam_size=5)
    return "".join(p.text for p in parts).strip()


def say(**what):
    sys.stdout.buffer.write((json.dumps(what) + "\\n").encode())
    sys.stdout.buffer.flush()


model = None
if sys.platform == "darwin" and platform.machine() == "arm64":
    try:
        model = load("mps", "float16")
        text(model, np.zeros(16000, dtype="float32"))
    except Exception:
        model = None
if model is None:
    model = load("cpu", "int8")
say(ready=True)
while True:
    head = sys.stdin.buffer.read(4)
    if len(head) < 4:
        break
    data = sys.stdin.buffer.read(struct.unpack("<I", head)[0])
    try:
        say(text=text(model, np.frombuffer(data, dtype="<f4")))
    except Exception as e:
        say(error=str(e)[:300])
`;

const env = (offline: boolean) => ({ ...process.env, HF_HOME: join(home(), "hub"), HF_HUB_DISABLE_TELEMETRY: "1", ...(offline ? { HF_HUB_OFFLINE: "1" } : {}), PYTHONIOENCODING: "utf-8" });
const args = (size: SpeechSize, offline: boolean) => [join(home(), "helper.py"), SPEECH[size].repo, SPEECH[size].revision, join(home(), "models"), offline ? "1" : "0"];

let installing: Promise<void> | null = null;
export function installVoice(size: SpeechSize, signal: AbortSignal): Promise<void> {
  return (installing ??= install(size, signal).finally(() => (installing = null)));
}

async function install(size: SpeechSize, signal: AbortSignal) {
  if (voiceReady(size)) return;
  const temp = join(home(), "temp");
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  const run = promisify(execFile);
  try {
    if (!voiceReady("small") && !voiceReady("large")) {
      const uv = await fetchUv(temp, signal);
      assertReachable("https://pypi.org");
      const set = { env: { ...uvEnv(home(), temp) }, signal, timeout: 1_200_000, maxBuffer: 1 << 24, windowsHide: true };
      rmSync(join(home(), "env"), { recursive: true, force: true });
      await run(uv, ["venv", "--python", "3.13", join(home(), "env")], set);
      await run(uv, ["pip", "install", "--python", python(), "--only-binary", ":all:", "--exclude-newer", NEWEST, `faster-whisper==${WHISPER}`], set);
    }
    writeFileSync(join(home(), "helper.py"), HELPER);
    assertReachable("https://huggingface.co");
    // Loading it once fetches the model, and shows that it works on this computer.
    const child = run(python(), args(size, false), { env: env(false), signal, timeout: 3_600_000, windowsHide: true });
    child.child.stdin!.end();
    const { stdout } = await child;
    if (!stdout.includes('"ready"')) throw new Error("The speech model did not start.");
    writeFileSync(marker(size), wanted(size));
  } catch (e) {
    signal.throwIfAborted();
    throw new Error(`Voice input could not be installed. ${String((e as any).stderr || (e as Error).message).trim().slice(-400)}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Keeps the model loaded between recordings, and frees its memory after five minutes without one. */
export class Listener {
  private child: ChildProcess | null = null;
  private size: SpeechSize | null = null;
  private rest = "";
  private waiting: ((line: any) => void)[] = [];
  private idle: NodeJS.Timeout | null = null;
  private turn: Promise<unknown> = Promise.resolve();

  /** Takes 32-bit samples, 16000 a second. */
  hear(samples: Uint8Array, size: SpeechSize): Promise<string> {
    const next = this.turn.then(() => this.work(samples, size));
    this.turn = next.catch(() => {});
    return next;
  }

  private line(): Promise<any> {
    return new Promise((r) => this.waiting.push(r));
  }

  private async work(samples: Uint8Array, size: SpeechSize): Promise<string> {
    if (!voiceReady(size)) throw new Error("Voice input is not installed yet.");
    if (this.idle) clearTimeout(this.idle);
    if (this.size !== size) this.close();
    if (!this.child) {
      this.size = size;
      const child = (this.child = spawn(python(), args(size, true), { env: env(true), stdio: ["pipe", "pipe", "ignore"], windowsHide: true }));
      const end = () => {
        if (this.child !== child) return;
        this.child = null;
        for (const w of this.waiting.splice(0)) w({ error: "The speech model stopped." });
      };
      child.on("error", end);
      child.on("exit", end);
      child.stdin!.on("error", () => {});
      child.stdout!.on("data", (d) => {
        this.rest += d;
        for (let i = this.rest.indexOf("\n"); i >= 0; i = this.rest.indexOf("\n")) {
          const text = this.rest.slice(0, i);
          this.rest = this.rest.slice(i + 1);
          this.waiting.shift()?.(JSON.parse(text));
        }
      });
      const first = await this.line();
      if (first.error) throw new Error(first.error);
    }
    const head = Buffer.alloc(4);
    head.writeUInt32LE(samples.byteLength);
    this.child!.stdin!.write(Buffer.concat([head, samples]));
    const r = await this.line();
    this.idle = setTimeout(() => this.close(), 300_000);
    this.idle.unref();
    if (r.error) throw new Error(r.error);
    return r.text;
  }

  close() {
    const child = this.child;
    this.child = null;
    this.rest = "";
    child?.kill();
    for (const w of this.waiting.splice(0)) w({ error: "The speech model stopped." });
  }
}
