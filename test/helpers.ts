import { mkdtempSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { type Config, loadConfig } from "../src/config.ts";
import { Session, type SessionEvent, type Status } from "../src/session.ts";

export const project = () => realpathSync(mkdtempSync(join(tmpdir(), "locode-")));
export const call = (name: string, args: object): object => ({ tool_calls: [{ index: 0, id: `c${Math.random()}`, function: { name, arguments: JSON.stringify(args) } }] });

/** A project with a stand-in llama.cpp model that gives the listed replies in turn. */
export async function open(replies: (object | ((body: any) => object))[], extra: Partial<Config> = {}, root = project(), onEvent: (e: SessionEvent, s: Session) => void = () => {}) {
  const requests: any[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      if (req.url === "/props") return res.end(JSON.stringify({ model_alias: "m", n_ctx: 32768 }));
      if (req.url !== "/v1/chat/completions") return (res.statusCode = 404), res.end();
      requests.push(JSON.parse(text));
      const r = replies.shift() ?? { content: "done" };
      const delta = typeof r === "function" ? r(requests.at(-1)) : r;
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const events: SessionEvent[] = [];
  const s: Session = new Session(root, { ...loadConfig(), chatUrls: [url], startHelpers: false, autocomplete: false, modelDirs: [], embedUrl: "http://127.0.0.1:1", ...extra }, (e) => {
    events.push(e);
    onEvent(e, s);
  });
  after(() => (s.close(), server.closeAllConnections(), server.close()));
  await s.start();
  const entries = () => [...new Map(events.flatMap((e) => (e.type === "entry" ? [[e.entry.id, e.entry] as const] : []))).values()];
  const status = async (): Promise<Status> => {
    await new Promise((r) => setTimeout(r, 90));
    return events.filter((e) => e.type === "status").at(-1)!.status;
  };
  return { s, root, url, requests, events, entries, status };
}
