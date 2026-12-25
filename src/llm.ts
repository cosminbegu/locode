import type { Price } from "./usage.ts";
import { assertReachable, explain, resolveKey } from "./services.ts";

/** What a service turned out not to accept, learned from its first error. */
type Quirks = { noUsage?: boolean; noThinking?: boolean; reasoning?: "always" | "never"; noTemperature?: boolean };
export type Backend = { kind: "llama" | "ollama" | "openai"; url: string; model: string; label: string; ctx: number; vision?: boolean; service?: string; key?: string; price?: Price; quirks?: Quirks };

export type ToolCall = { id: string; name: string; args: Record<string, any>; error?: string };

export type Message = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  reasoning?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  /** Written by the agent loop, not by the person. */
  synthetic?: boolean;
  /** On a summary: what the person wrote before it, word for word. */
  said?: string[];
  /** Pictures as data URLs. */
  images?: string[];
};

export type ToolSpec = { name: string; description: string; parameters: Record<string, any> };

/** Told about every reply that reports how many tokens it used. */
export const meter: { onUsage?: (b: Backend, tokensIn: number, tokensOut: number) => void } = {};

export type ChatResult = {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  promptTokens?: number;
  replyTokens?: number;
  tokensPerSecond?: number;
  truncated: boolean;
};

export type ChatOptions = {
  tools?: ToolSpec[];
  signal?: AbortSignal;
  thinking?: boolean;
  maxTokens?: number;
  numCtx?: number;
  temperature?: number;
  onText?: (t: string) => void;
  onReasoning?: (t: string) => void;
};

async function getJson(url: string, timeout = 1500, body?: unknown): Promise<any> {
  assertReachable(url);
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

const baseName = (p: string) => p.split("/").pop()!.replace(/\.gguf$/, "");

/** Lists the chat models a server offers, or [] if nothing answers there. */
export async function probe(url: string): Promise<Backend[]> {
  try {
    const props = await getJson(`${url}/props`);
    const ctx = props.default_generation_settings?.n_ctx ?? props.n_ctx ?? 8192;
    const model = props.model_alias || "local";
    return [{ kind: "llama", url, model, label: props.model_path ? baseName(props.model_path) : model, ctx, vision: props.modalities?.vision === true }];
  } catch {}
  try {
    const { models } = await getJson(`${url}/api/tags`);
    const chat = models.filter((m: any) => !/embed|bge-|minilm/i.test(m.name));
    return await Promise.all(
      chat.map(async (m: any) => {
        const info = await getJson(`${url}/api/show`, 3000, { model: m.name }).catch(() => ({}));
        const key = Object.keys(info.model_info ?? {}).find((k) => k.endsWith(".context_length"));
        return { kind: "ollama", url, model: m.name, label: m.name, ctx: key ? info.model_info[key] : 8192, vision: !!info.capabilities?.includes("vision") } as Backend;
      }),
    );
  } catch {}
  return [];
}

export async function healthy(url: string): Promise<boolean> {
  try {
    return (await getJson(`${url}/health`, 800)).status === "ok";
  } catch {
    return false;
  }
}

async function* lines(res: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body as any) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      yield buf.slice(0, nl).trimEnd();
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) yield buf.trim();
}

function parseArgs(raw: string): { args: Record<string, any>; error?: string } {
  try {
    const v = JSON.parse(raw || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return { args: v };
    return { args: {}, error: "Tool arguments must be a JSON object." };
  } catch (e) {
    return { args: {}, error: `Tool arguments were not valid JSON: ${(e as Error).message}` };
  }
}

/** Some models print tool calls as text instead of using the API field. Recover both common formats. */
export function recoverToolCalls(text: string, known: Set<string>): { calls: ToolCall[]; rest: string } {
  const calls: ToolCall[] = [];
  const add = (name: string, parsed: { args: Record<string, any>; error?: string }) => {
    if (!known.has(name)) return false;
    calls.push({ id: `text_${Date.now()}_${calls.length}`, name, ...parsed });
    return true;
  };
  let rest = text.replace(/(?:<tool_call>\s*)?<function=([\w-]+)>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/g, (all, name, body) => {
    const args: Record<string, any> = {};
    for (const m of body.matchAll(/<parameter=([\w-]+)>\n?([\s\S]*?)\n?<\/parameter>/g)) args[m[1]] = m[2];
    return add(name, { args }) ? "" : all;
  });
  rest = rest.replace(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g, (all, json) => {
    try {
      const v = JSON.parse(json);
      const raw = v.arguments ?? v.parameters ?? {};
      return add(v.name, typeof raw === "string" ? parseArgs(raw) : { args: raw }) ? "" : all;
    } catch {
      return all;
    }
  });
  return { calls, rest: rest.trim() };
}

/** Services differ in the details. Notes what this one objected to, and says whether another try makes sense. */
function adapt(b: Backend, error: string): boolean {
  const q = (b.quirks ??= {});
  if (/reasoning_content/.test(error) && q.reasoning !== "never") q.reasoning = q.reasoning ? "never" : "always";
  else if (/stream_options|include_usage/.test(error) && !q.noUsage) q.noUsage = true;
  else if (/temperature/.test(error) && !q.noTemperature) q.noTemperature = true;
  else if (/thinking/i.test(error) && !q.noThinking) q.noThinking = true;
  else return false;
  return true;
}

export async function chat(b: Backend, messages: Message[], opts: ChatOptions = {}): Promise<ChatResult> {
  assertReachable(b.url);
  const tools = opts.tools?.map((t) => ({ type: "function", function: t }));
  const out: ChatResult = { content: "", reasoning: "", toolCalls: [], truncated: false };
  const text = (t?: string) => t && ((out.content += t), opts.onText?.(t));
  const think = (t?: string) => t && ((out.reasoning += t), opts.onReasoning?.(t));

  const wire = () => messages.map((m) => {
    const w: any = { role: m.role, content: m.content };
    if (m.images?.length) {
      // The conversation may have moved from a model that sees images to one that does not.
      if (!b.vision) w.content += "\n[Attached images are not shown, because this model cannot read images.]";
      else if (b.kind === "ollama") w.images = m.images.map((u) => u.slice(u.indexOf(",") + 1));
      else w.content = [{ type: "text", text: m.content }, ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))];
    }
    if (m.toolCalls?.length)
      w.tool_calls = m.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: b.kind === "ollama" ? c.args : JSON.stringify(c.args) },
      }));
    if (m.role === "tool") b.kind === "ollama" ? (w.tool_name = m.toolName) : (w.tool_call_id = m.toolCallId);
    if (b.kind === "openai") {
      if (m.role === "assistant" && b.quirks?.reasoning !== "never" && (m.reasoning || b.quirks?.reasoning === "always")) w.reasoning_content = m.reasoning ?? "";
    } else if (m.reasoning) w[b.kind === "ollama" ? "thinking" : "reasoning_content"] = m.reasoning;
    return w;
  });

  const body = (): any =>
    b.kind === "openai"
      ? {
          model: b.model,
          messages: wire(),
          tools,
          stream: true,
          ...(opts.temperature === undefined || b.quirks?.noTemperature ? {} : { temperature: opts.temperature }),
          ...(b.quirks?.noUsage ? {} : { stream_options: { include_usage: true } }),
          // Only these services document this switch, and others reject fields they do not know.
          ...(opts.thinking === false && !b.quirks?.noThinking && /(^|\.)(deepseek\.com|z\.ai|bigmodel\.cn)$/.test(new URL(b.url).hostname) ? { thinking: { type: "disabled" } } : {}),
        }
      : b.kind === "llama"
      ? {
          model: b.model,
          messages: wire(),
          tools,
          stream: true,
          stream_options: { include_usage: true },
          cache_prompt: true,
          max_tokens: opts.maxTokens ?? 8192,
          temperature: opts.temperature ?? 0.3,
          ...(opts.thinking === false ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }
      : {
          model: b.model,
          messages: wire(),
          tools,
          stream: true,
          ...(opts.thinking === false ? { think: false } : {}),
          // Ollama silently truncates to a small default window unless num_ctx is sent.
          options: { num_ctx: opts.numCtx ?? 16384, temperature: opts.temperature ?? 0.3, num_predict: opts.maxTokens ?? 8192 },
        };

  const key = b.kind === "openai" && b.key ? resolveKey(b.key) : "";
  const post = () =>
    fetch(b.url + { llama: "/v1/chat/completions", openai: "/chat/completions", ollama: "/api/chat" }[b.kind], {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body()),
      signal: opts.signal,
    });
  let res = await post();
  for (let tries = 0; !res.ok; tries++) {
    const text = await res.text();
    if (b.kind !== "openai") throw new Error(`Model server error ${res.status}: ${text.slice(0, 400)}`);
    if (tries >= 3 || (res.status !== 400 && res.status !== 422) || !adapt(b, text)) throw new Error(explain(res.status, text, b.service ?? "The service"));
    res = await post();
  }

  const partial: { id: string; name: string; args: string }[] = [];
  let finished = false;
  for await (let line of lines(res)) {
    if (b.kind !== "ollama") {
      if (!line.startsWith("data:")) continue;
      line = line.slice(5).trim();
      if (line === "[DONE]") {
        finished = true;
        break;
      }
    }
    if (!line) continue;
    const j = JSON.parse(line);
    if (j.error) throw new Error(`Model server error: ${j.error.message ?? j.error}`);

    if (b.kind === "ollama") {
      think(j.message?.thinking);
      text(j.message?.content);
      for (const c of j.message?.tool_calls ?? [])
        out.toolCalls.push({ id: `ollama_${Date.now()}_${out.toolCalls.length}`, name: c.function.name, args: c.function.arguments ?? {} });
      if (j.done) {
        finished = true;
        out.promptTokens = j.prompt_eval_count;
        out.replyTokens = j.eval_count;
        out.truncated = j.done_reason === "length";
        if (j.eval_duration) out.tokensPerSecond = j.eval_count / (j.eval_duration / 1e9);
      }
      continue;
    }

    const choice = j.choices?.[0];
    think(choice?.delta?.reasoning_content ?? choice?.delta?.reasoning);
    text(choice?.delta?.content);
    for (const c of choice?.delta?.tool_calls ?? []) {
      const p = (partial[c.index ?? 0] ??= { id: "", name: "", args: "" });
      if (c.id) p.id = c.id;
      if (c.function?.name) p.name += c.function.name;
      if (c.function?.arguments) p.args += c.function.arguments;
    }
    if (choice?.finish_reason) {
      finished = true;
      out.truncated = choice.finish_reason === "length";
    }
    if (j.usage) {
      out.promptTokens = j.usage.prompt_tokens;
      out.replyTokens = j.usage.completion_tokens;
    }
    if (j.timings) out.tokensPerSecond = j.timings.predicted_per_second;
  }
  if (out.promptTokens) meter.onUsage?.(b, out.promptTokens, out.replyTokens ?? 0);
  if (!finished) throw new Error("The model server closed the connection before finishing its reply.");

  for (const [i, p] of partial.entries()) {
    if (!p) continue;
    out.toolCalls.push({ id: p.id || `call_${Date.now()}_${i}`, name: p.name, ...parseArgs(p.args) });
  }
  if (!out.toolCalls.length && opts.tools && out.content.includes("<")) {
    const { calls, rest } = recoverToolCalls(out.content, new Set(opts.tools.map((t) => t.name)));
    if (calls.length) {
      out.toolCalls = calls;
      out.content = rest;
    }
  }
  return out;
}

export type FimRequest = {
  prefix: string;
  suffix: string;
  extra: { filename: string; text: string }[];
  singleLine: boolean;
  signal?: AbortSignal;
};

export type FimTarget = { kind: "llama"; url: string } | { kind: "ollama"; url: string; model: string };

export async function infill(t: FimTarget, r: FimRequest): Promise<string> {
  assertReachable(t.url);
  const nPredict = r.singleLine ? 48 : 128;
  const stop = r.singleLine ? ["\n"] : ["\n\n\n"];
  const [path, body] =
    t.kind === "llama"
      ? [
          "/infill",
          {
            input_prefix: r.prefix,
            input_suffix: r.suffix,
            input_extra: r.extra,
            n_predict: nPredict,
            t_max_predict_ms: 1200,
            temperature: 0,
            cache_prompt: true,
            stop,
          },
        ]
      : ["/api/generate", { model: t.model, prompt: r.prefix, suffix: r.suffix, stream: false, options: { temperature: 0, num_predict: nPredict, stop } }];
  const res = await fetch(t.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: r.signal,
  });
  if (!res.ok) throw new Error(`Autocomplete error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as any;
  return (t.kind === "llama" ? j.content : j.response) ?? "";
}

export type EmbedTarget = FimTarget;

export async function embed(t: EmbedTarget, input: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  assertReachable(t.url);
  const [path, body] = t.kind === "llama" ? ["/v1/embeddings", { input }] : ["/api/embed", { model: t.model, input }];
  const res = await fetch(t.url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`Embedding error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as any;
  const vectors: number[][] =
    t.kind === "llama" ? j.data.sort((a: any, b: any) => a.index - b.index).map((d: any) => d.embedding) : j.embeddings;
  return vectors.map((v) => {
    const f = Float32Array.from(v);
    let n = 0;
    for (const x of f) n += x * x;
    n = Math.sqrt(n) || 1;
    return f.map((x) => x / n);
  });
}
