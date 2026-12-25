import type { Backend } from "./llm.ts";
import type { Price } from "./usage.ts";

/** An online or self-hosted service with an OpenAI-compatible API. */
export type Service = { name: string; url: string; key: string; models: ServiceModel[]; context: number };
export type ServiceModel = { id: string; context?: number; vision?: boolean; price?: Price };

/** While offline is on, nothing in the app may contact an address outside this computer or its network. */
export const network = { offline: false };
export function assertReachable(url: string) {
  if (network.offline && !isPrivate(url)) throw new Error(`Offline is on, so ${new URL(url).host} was not contacted. Switch it off in the bar at the bottom.`);
}

/** Accepts what people copy from documentation, including the address of the chat endpoint itself. */
export function cleanUrl(typed: string): string {
  let url: URL;
  try {
    url = new URL(typed.trim());
  } catch {
    throw new Error("Enter the full address, for example https://api.example.com/v1");
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("The address must start with https:// or http://");
  if (url.username || url.password) throw new Error("Put the key in the key field, not in the address.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|models)$/, "")}`;
}

export function isPrivate(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return /^(127|10|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\./.test(host);
  if (host.includes(":")) return /^(::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(host);
  return host === "localhost" || !host.includes(".") || /\.(localhost|local|lan|internal|home\.arpa)$/i.test(host);
}

/** A key may be written as ${NAME} to read it from an environment variable. */
export function resolveKey(key: string): string {
  const name = key.match(/^\$\{(\w+)\}$/)?.[1];
  if (!name) return key;
  const value = process.env[name];
  if (!value) throw new Error(`The environment variable ${name} is not set.`);
  return value;
}

export function explain(status: number, body: string, who: string): string {
  let text = body;
  try {
    const j = JSON.parse(body);
    const e = j.error ?? j;
    text = typeof e === "string" ? e : (e.message ?? j.message ?? j.detail ?? body);
  } catch {}
  text = String(typeof text === "string" ? text : JSON.stringify(text)).slice(0, 300);
  if (status === 401 || status === 403) return `${who} refused the API key. ${text}`;
  if (status === 402) return `${who} says there is not enough credit. ${text}`;
  if (status === 404) return `${who} does not know this address or model. ${text}`;
  if (status === 429) return `${who} is limiting requests, or the quota is used up. Try again later. ${text}`;
  return `${who} answered with error ${status}. ${text}`;
}

async function listAt(url: string, key: string, who: string): Promise<ServiceModel[] | null> {
  assertReachable(url);
  const res = await fetch(`${url}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(20_000) });
  if (res.status === 401 || res.status === 403) throw new Error(explain(res.status, await res.text(), who));
  if (!res.ok) return null;
  const j: any = await res.json().catch(() => null);
  const list = Array.isArray(j) ? j : (j?.data ?? j?.models);
  if (!Array.isArray(list)) return null;
  return list
    .map((m: any) => {
      const inputs = m.architecture?.input_modalities ?? m.input_modalities ?? m.modalities?.input ?? m.supported_input_modalities;
      const context = Number(m.context_length ?? m.context_window ?? m.max_model_len ?? m.max_context_length);
      // OpenRouter gives the price of a single token.
      const [cheap, dear] = [Number(m.pricing?.prompt) * 1e6, Number(m.pricing?.completion) * 1e6];
      return { id: String(m.id ?? m.name ?? ""), ...(cheap >= 0 && dear >= 0 ? { price: { in: cheap, out: dear } } : {}), ...(context > 0 ? { context } : {}), ...(Array.isArray(inputs) ? { vision: inputs.includes("image") } : {}) };
    })
    .filter((m) => m.id && !/embed|whisper|tts|dall-e|moderation|rerank|transcribe/i.test(m.id));
}

/** Asks the service what it offers. Falls back to the names the user typed. */
export async function connect(typed: { name: string; url: string; key: string; models: string[]; context: number; vision: boolean }): Promise<Service> {
  let url = cleanUrl(typed.url);
  const key = resolveKey(typed.key);
  if (key && url.startsWith("http:") && !isPrivate(url)) throw new Error("This address uses http, so your key would be sent unprotected. Use the https address.");
  let found: ServiceModel[] | null = null;
  try {
    found = await listAt(url, key, typed.name);
    if (!found && new URL(url).pathname === "/") {
      found = await listAt(`${url}/v1`, key, typed.name);
      if (found) url += "/v1";
    }
  } catch (e) {
    if (!/fetch failed|timeout|aborted/i.test((e as Error).message)) throw e;
    throw new Error(`Could not reach ${new URL(url).host}. Check the address and your connection.`);
  }
  const wanted = typed.models.map((id) => ({ ...found?.find((m) => m.id === id), id }));
  const models = (wanted.length ? wanted : (found ?? [])).map((m) => (typed.vision ? { ...m, vision: true } : m));
  if (!models.length) throw new Error(`${typed.name} did not list its models. Type the model name from its documentation.`);
  return { name: typed.name, url, key: typed.key, models, context: typed.context };
}

export function serviceBackends(services: Service[]): Backend[] {
  return services.flatMap((s) =>
    s.models.map((m) => ({ kind: "openai" as const, url: s.url, model: m.id, label: m.id, service: s.name, key: s.key, ctx: m.context ?? s.context, vision: m.vision === true, price: m.price })),
  );
}
