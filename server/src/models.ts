// The newest model of each line (sonnet, opus, …), so a tenant can ask for "sonnet" and never hold a version.
// Once a day the Models API is listed (through the proxy, like every request); a line's new model is adopted only
// after one tiny turn on it succeeds, else the line stays where it is until the next check. Kept in
// data/models.json, so a restart neither checks again early nor forgets.
import { readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Socket } from "node:net";
import { credential, type Config } from "./config.ts";
import { runTurn } from "./runner.ts";

const CHECK_MS = 24 * 3600_000;

export interface LineModel { line: string; id: string; name: string }
interface State { checkedAt: string; models: LineModel[] }
interface ApiModel { id: string; display_name: string; created_at: string; line?: string | null; lifecycle?: string }

/** The newest active model of each line. */
export function newest(list: ApiModel[]): LineModel[] {
  const by = new Map<string, ApiModel>();
  for (const m of list) {
    if (!m.line || (m.lifecycle && m.lifecycle !== "active")) continue;
    const cur = by.get(m.line);
    if (!cur || Date.parse(m.created_at) > Date.parse(cur.created_at)) by.set(m.line, m);
  }
  return [...by.values()].map((m) => ({ line: m.line as string, id: m.id, name: m.display_name.replace(/^Claude /, "") }));
}

/** The next state: a changed line is taken only when works() says so, otherwise its current model stays. */
export async function advance(cur: LineModel[], found: LineModel[], works: (id: string) => Promise<boolean>): Promise<LineModel[]> {
  const out = new Map(cur.map((m) => [m.line, m]));
  for (const m of found) if (out.get(m.line)?.id === m.id || (await works(m.id))) out.set(m.line, m);
  return [...out.values()];
}

/** GET https://api.anthropic.com/v1/models through the proxy (CONNECT); there is no direct path. */
async function listModels(cfg: Config): Promise<ApiModel[]> {
  const key = credential(cfg);
  const proxy = new URL(cfg.proxy);
  const host = "api.anthropic.com";
  const signal = AbortSignal.timeout(30_000);
  const socket = await new Promise<Socket>((resolve, reject) => {
    const auth = proxy.username ? { "proxy-authorization": "Basic " + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64") } : {};
    const via = proxy.protocol === "https:" ? https : http;
    via.request({ host: proxy.hostname, port: proxy.port || (proxy.protocol === "https:" ? 443 : 80), method: "CONNECT", path: `${host}:443`, headers: { host: `${host}:443`, ...auth }, signal })
      .on("connect", (res, s) => (res.statusCode === 200 ? resolve(s as Socket) : (s.destroy(), reject(new Error(`proxy CONNECT ${res.statusCode}`)))))
      .on("error", reject)
      .end();
  });
  try {
    return await new Promise<ApiModel[]>((resolve, reject) => {
      https.get({
        host, path: "/v1/models?limit=1000", socket, agent: false, signal,
        headers: { "anthropic-version": "2023-06-01", ...(/^sk-ant-oat/.test(key) ? { authorization: `Bearer ${key}`, "anthropic-beta": "oauth-2025-04-20" } : { "x-api-key": key }) },
      } as https.RequestOptions, (res) => {
        let b = "";
        res.setEncoding("utf8").on("data", (c) => (b += c)).on("error", reject).on("end", () => {
          try {
            if (res.statusCode !== 200) throw new Error(`models list: HTTP ${res.statusCode} ${b.slice(0, 200)}`);
            resolve((JSON.parse(b) as { data: ApiModel[] }).data);
          } catch (e) {
            reject(e);
          }
        });
      }).on("error", reject);
    });
  } finally {
    socket.destroy();
  }
}

/** One tiny turn, shaped like the apps' turns (adaptive thinking + effort). */
async function works(cfg: Config, id: string): Promise<boolean> {
  let ok = false;
  try {
    const home = path.resolve(cfg.dataDir, "tenants", "agentd");
    await runTurn(cfg, "agentd", { token: "", home }, {
      prompt: "Reply with just: ok", model: id, label: "model-check", maxTurns: 1, persistSession: false,
      systemPrompt: { type: "custom", prompt: "Be brief.", snapshot: false }, thinking: { type: "adaptive", display: "summarized" }, effort: "medium",
    }, AbortSignal.timeout(120_000), (m) => {
      const r = m as { type?: string; subtype?: string; is_error?: boolean; modelUsage?: Record<string, unknown> };
      if (r.type === "result") ok = r.subtype === "success" && !r.is_error && id in (r.modelUsage ?? {});
    });
  } catch (e) {
    console.error(JSON.stringify({ msg: "model check failed", model: id, error: (e as Error).message }));
    return false;
  }
  if (!ok) console.error(JSON.stringify({ msg: "model check failed", model: id }));
  return ok;
}

export class Models {
  private state: State = { checkedAt: "", models: [] };
  private cfg: Config;
  private file: string;

  constructor(cfg: Config) {
    this.cfg = cfg;
    this.file = path.join(cfg.dataDir, "models.json");
    try {
      this.state = JSON.parse(readFileSync(this.file, "utf8")) as State;
    } catch {
      /* first start */
    }
  }

  view = (): State => this.state;

  /** "sonnet" → its current model; anything else (a full id, an unknown line, none) is passed on as it is. */
  resolve = (model?: string): string | undefined => this.state.models.find((m) => m.line === model)?.id ?? model;

  /** Checks now when the last check is a day old, then daily. */
  start(): void {
    const age = Date.now() - (Date.parse(this.state.checkedAt) || 0);
    setTimeout(() => void this.check().finally(() => setInterval(() => void this.check(), CHECK_MS)), Math.max(0, CHECK_MS - age));
  }

  private async check(): Promise<void> {
    try {
      const before = this.state.models;
      const models = await advance(before, newest(await listModels(this.cfg)), (id) => works(this.cfg, id));
      this.state = { checkedAt: new Date().toISOString(), models };
      mkdirSync(this.cfg.dataDir, { recursive: true });
      writeFileSync(this.file + ".tmp", JSON.stringify(this.state, null, 2) + "\n");
      renameSync(this.file + ".tmp", this.file);
      for (const m of models) {
        const old = before.find((b) => b.line === m.line)?.id;
        if (old !== m.id) console.log(JSON.stringify({ msg: "model line moved", line: m.line, from: old ?? null, to: m.id }));
      }
    } catch (e) {
      console.error(JSON.stringify({ msg: "models check failed", error: (e as Error).message }));
    }
  }
}
