import type { SpeechSize } from "../src/voice.ts";

type Tools = { call<T = any>(name: string, ...args: unknown[]): Promise<T>; toast(text: string): void; pick(title: string, options: { label: string; detail?: string; run: () => void }[]): void; heard(text: string): void };
type State = { size: "" | SpeechSize; ready: boolean };
export const SIZES: { size: SpeechSize; label: string; detail: string }[] = [
  { size: "large", label: "Large speech model", detail: "Much better for languages other than English. About 2.1 GB. Best on a Mac with Apple Silicon or a fast PC" },
  { size: "small", label: "Small speech model", detail: "Good for English. About 0.9 GB" },
];

/** The microphone button next to the message. Speech becomes text on this computer. */
export function createVoice({ call, toast, pick, heard }: Tools) {
  const button = document.getElementById("mic") as HTMLButtonElement;
  let recorder: MediaRecorder | null = null;
  let busy = false;
  const look = (state: "" | "recording" | "busy", title: string) => {
    button.dataset.state = state;
    button.title = title;
    button.setAttribute("aria-label", title);
  };
  const rest = () => look("", "Speak your message");

  async function install(size: SpeechSize) {
    busy = true;
    look("busy", "Installing voice input");
    toast("Installing voice input. This happens once and can take some minutes.");
    try {
      await call("voiceInstall", size);
      toast("Voice input is ready. Press the microphone and speak.");
    } catch (e) {
      toast((e as Error).message);
    }
    busy = false;
    rest();
  }
  const choose = () => pick("Choose a speech model to install", SIZES.map((s) => ({ label: s.label, detail: s.detail, run: () => void install(s.size) })));

  /** Whisper needs one channel with 16000 samples a second. */
  async function samples(blob: Blob): Promise<Uint8Array> {
    const reader = new AudioContext();
    const sound = await reader.decodeAudioData(await blob.arrayBuffer());
    void reader.close();
    const out = new OfflineAudioContext(1, Math.max(1, Math.ceil(sound.duration * 16000)), 16000);
    const source = out.createBufferSource();
    source.buffer = sound;
    source.connect(out.destination);
    source.start();
    const data = (await out.startRendering()).getChannelData(0);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  async function record() {
    if (!(await call<boolean>("voiceAllowed"))) throw new Error("locode may not use the microphone. Allow it in System Settings, under Privacy & Security, Microphone.");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => {
      throw new Error("No microphone could be used.");
    });
    const parts: Blob[] = [];
    const r = (recorder = new MediaRecorder(stream));
    r.ondataavailable = (e) => {
      parts.push(e.data);
    };
    const limit = window.setTimeout(() => r.state === "recording" && r.stop(), 300_000);
    r.onstop = async () => {
      clearTimeout(limit);
      for (const t of stream.getTracks()) t.stop();
      recorder = null;
      busy = true;
      look("busy", "Turning your speech into text");
      try {
        const text = await call<string>("voiceText", await samples(new Blob(parts, { type: r.mimeType })));
        if (text) heard(text);
        else toast("No speech was heard.");
      } catch (e) {
        toast((e as Error).message);
      }
      busy = false;
      rest();
    };
    r.start();
    look("recording", "Stop, and turn your speech into text");
  }

  async function press() {
    if (recorder) return recorder.stop();
    if (busy) return toast("Voice input is still busy.");
    const s = await call<State>("voiceState");
    if (!s.ready) return choose();
    await record();
  }
  button.onclick = () => void press().catch((e) => toast(e.message));
  rest();
  return { press: () => void press().catch((e) => toast(e.message)), choose };
}
