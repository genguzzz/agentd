// One turn = one Claude Agent SDK query() with the options a tenant sent, after agentd puts in what it owns:
// the credential, the proxy (the CLI's whole environment is replaced, so nothing leaks in), the tenant's home
// (its session transcripts, so resume works), the permission mode and the queue. Tools stay in the tenant:
// only MCP servers over HTTP on this host are accepted, plus the built-in WebSearch / WebFetch.
import { mkdirSync, appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { credential, type Config, type Tenant } from "./config.ts";

// The SDK calls process.report.getReport() before every query; by default a report reverse-resolves the peer
// of every open socket, which held turns 1–4 s in mediahub. The fields the SDK reads don't need the network part.
(process.report as NodeJS.ProcessReport & { excludeNetwork: boolean }).excludeNetwork = true;

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const WEB_TOOLS = new Set(["WebSearch", "WebFetch"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** What a tenant may set. Everything else in its options is refused, not silently dropped. */
export interface TurnRequest {
  prompt: string;
  /** more user messages may arrive during the turn (POST /v1/turns/:id/input) until its first result */
  steerable?: boolean;
  outputFormat?: Options["outputFormat"];
  persistSession?: boolean;
  disallowedTools?: string[];
  /** skills from the tenant's projectDir (only for tenants that have one) */
  skills?: string[];
  model?: string;
  systemPrompt?: string | { type: "custom"; prompt: string; snapshot?: boolean } | { type: "preset"; preset: "claude_code"; append?: string };
  tools?: string[]; // built-in tools: only WebSearch / WebFetch
  allowedTools?: string[];
  mcpServers?: Record<string, { type: "http"; url: string; headers?: Record<string, string> }>;
  maxTurns?: number;
  thinking?: Options["thinking"];
  effort?: Options["effort"];
  resume?: string;
  includePartialMessages?: boolean;
  /** shown in usage logs and as CLAUDE_AGENT_SDK_CLIENT_APP */
  label?: string;
}

const ALLOWED = new Set(["prompt", "model", "systemPrompt", "tools", "allowedTools", "mcpServers", "maxTurns", "thinking", "effort", "resume",
  "includePartialMessages", "label", "steerable", "outputFormat", "persistSession", "disallowedTools", "skills"]);

export function validate(body: unknown, tenant: Tenant): TurnRequest {
  if (!body || typeof body !== "object") throw new HttpError(400, "body must be a JSON object");
  const r = body as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !ALLOWED.has(k));
  if (extra.length) throw new HttpError(400, `not allowed: ${extra.join(", ")}`);
  if (typeof r.prompt !== "string" || !r.prompt.trim()) throw new HttpError(400, "prompt is required");
  const tools = (r.tools as string[] | undefined) ?? [];
  const skills = r.skills as string[] | undefined;
  if (skills != null && (!tenant.projectDir || !Array.isArray(skills) || skills.some((s) => typeof s !== "string" || !/^[a-z0-9-]+$/.test(s)))) {
    throw new HttpError(400, tenant.projectDir ? "skills: names only" : "skills: this tenant has no projectDir");
  }
  if (!Array.isArray(tools) || tools.some((t) => !WEB_TOOLS.has(t) && !(t === "Skill" && skills?.length))) throw new HttpError(400, "tools: only WebSearch, WebFetch (and Skill with skills)");
  const mcp = (r.mcpServers ?? {}) as TurnRequest["mcpServers"];
  for (const [name, s] of Object.entries(mcp ?? {})) {
    if (!/^[a-z][a-z0-9_-]{0,30}$/i.test(name)) throw new HttpError(400, `mcp server name ${name}`);
    if (s?.type !== "http") throw new HttpError(400, `mcp server ${name}: only type "http"`);
    let u: URL;
    try {
      u = new URL(s.url);
    } catch {
      throw new HttpError(400, `mcp server ${name}: bad url`);
    }
    if (!LOCAL_HOSTS.has(u.hostname) || u.protocol !== "http:") throw new HttpError(400, `mcp server ${name}: must be http on this host`);
  }
  const max = tenant.maxTurns ?? 40;
  if (r.maxTurns != null && (typeof r.maxTurns !== "number" || r.maxTurns < 1 || r.maxTurns > max)) throw new HttpError(400, `maxTurns: 1..${max}`);
  return r as unknown as TurnRequest;
}

// ---------- queue: one subscription, so one limit across every tenant ----------

let running = 0;
const waiting: Array<() => void> = [];

async function slot(cfg: Config, signal: AbortSignal): Promise<() => void> {
  if (running >= cfg.maxConcurrent) {
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(t);
        signal.removeEventListener("abort", gone);
        resolve();
      };
      const t = setTimeout(() => {
        waiting.splice(waiting.indexOf(go), 1);
        reject(new HttpError(429, `所有 AI 通道都在忙（${cfg.maxConcurrent} 个），稍后再试`));
      }, cfg.queueTimeoutMs);
      const gone = () => {
        clearTimeout(t);
        waiting.splice(waiting.indexOf(go), 1);
        reject(new HttpError(499, "client closed"));
      };
      signal.addEventListener("abort", gone, { once: true });
      waiting.push(go);
    });
  }
  running++;
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    running--;
    waiting.shift()?.();
  };
}

export const stats = () => ({ running, waiting: waiting.length });

// ---------- the CLI environment ----------

function env(cfg: Config, tenantId: string, t: Tenant, label: string): Record<string, string> {
  const key = credential(cfg);
  const noProxy = "127.0.0.1,localhost,::1";
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: t.home,
    CLAUDE_CONFIG_DIR: t.home,
    TZ: process.env.TZ ?? "Asia/Shanghai",
    ...(/^sk-ant-oat/.test(key) ? { CLAUDE_CODE_OAUTH_TOKEN: key } : { ANTHROPIC_API_KEY: key }),
    HTTPS_PROXY: cfg.proxy, HTTP_PROXY: cfg.proxy, https_proxy: cfg.proxy, http_proxy: cfg.proxy, NO_PROXY: noProxy, no_proxy: noProxy,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ENABLE_TOOL_SEARCH: "false",
    CLAUDE_CODE_MAX_RETRIES: "3",
    MAX_MCP_OUTPUT_TOKENS: String(t.mcpOutputTokens ?? 12000),
    CLAUDE_AGENT_SDK_CLIENT_APP: label || tenantId,
  };
}

// ---------- steering: further user messages for a running turn ----------

type Inbox = { push: (text: string) => boolean };
const inboxes = new Map<string, { tenant: string; inbox: Inbox }>();

/** Adds a user message to a steerable turn of this tenant; false when the turn has no inbox (over, or not steerable). */
export function steer(turnId: string, tenant: string, text: string): boolean {
  const e = inboxes.get(turnId);
  return !!e && e.tenant === tenant && e.inbox.push(text);
}

type UserMessage = { type: "user"; message: { role: "user"; content: string }; parent_tool_use_id: null; session_id: string };

/** The prompt as a stream: the question, then steers, until close() (the first result). */
function promptStream(first: string): { messages: AsyncIterable<UserMessage>; inbox: Inbox; close: () => void } {
  const queue: string[] = [first];
  let wake: (() => void) | null = null;
  let closed = false;
  const msg = (text: string): UserMessage => ({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "" });
  return {
    inbox: {
      push: (text) => {
        if (closed) return false;
        queue.push(text);
        wake?.();
        return true;
      },
    },
    close: () => {
      closed = true;
      wake?.();
    },
    messages: (async function* () {
      for (;;) {
        while (queue.length) yield msg(queue.shift() as string);
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    })(),
  };
}

/** Runs the turn; each SDK message goes to send(). Resolves when the turn ends (or the client left). */
export async function runTurn(cfg: Config, tenantId: string, t: Tenant, r: TurnRequest, signal: AbortSignal, send: (m: SDKMessage | Record<string, unknown>) => void): Promise<void> {
  const free = await slot(cfg, signal);
  const abort = new AbortController();
  const stop = () => abort.abort();
  signal.addEventListener("abort", stop, { once: true });
  const t0 = Date.now();
  const cwd = r.skills?.length && t.projectDir ? t.projectDir : path.join(t.home, "work");
  mkdirSync(cwd, { recursive: true });
  const web = r.tools ?? [];
  const turnId = randomBytes(12).toString("base64url");
  const stream = r.steerable ? promptStream(r.prompt) : null;
  if (stream) inboxes.set(turnId, { tenant: tenantId, inbox: stream.inbox });
  send({ type: "agentd_turn", id: turnId });
  let result: Extract<SDKMessage, { type: "result" }> | null = null;
  try {
    const q = query({
      prompt: stream ? stream.messages : r.prompt,
      options: {
        model: r.model ?? cfg.defaultModel,
        ...(r.systemPrompt != null ? { systemPrompt: r.systemPrompt } : {}),
        tools: web,
        allowedTools: r.allowedTools ?? [...Object.keys(r.mcpServers ?? {}).map((n) => `mcp__${n}__*`), ...web],
        ...(r.disallowedTools ? { disallowedTools: r.disallowedTools } : {}),
        mcpServers: r.mcpServers ?? {},
        strictMcpConfig: true,
        settingSources: r.skills?.length ? ["project"] : [],
        ...(r.skills?.length ? { skills: r.skills } : {}),
        permissionMode: "dontAsk",
        maxTurns: r.maxTurns ?? t.maxTurns ?? 30,
        includePartialMessages: r.includePartialMessages ?? false,
        ...(r.thinking ? { thinking: r.thinking } : {}),
        ...(r.effort ? { effort: r.effort } : {}),
        ...(r.resume ? { resume: r.resume } : {}),
        ...(r.outputFormat ? { outputFormat: r.outputFormat } : {}),
        ...(r.persistSession === false ? { persistSession: false } : {}),
        abortController: abort,
        cwd,
        env: env(cfg, tenantId, t, r.label ?? ""),
        stderr: () => {},
      },
    });
    for await (const m of q) {
      if (m.type === "result") {
        result = m;
        stream?.close(); // steers after the first result are refused: the app starts a new turn
        inboxes.delete(turnId);
      }
      send(m);
    }
  } finally {
    stream?.close();
    inboxes.delete(turnId);
    signal.removeEventListener("abort", stop);
    free();
    logUsage(cfg, tenantId, r, result, Date.now() - t0, signal.aborted);
  }
}

function logUsage(cfg: Config, tenant: string, r: TurnRequest, m: Extract<SDKMessage, { type: "result" }> | null, ms: number, aborted: boolean) {
  const line = {
    ts: new Date().toISOString(), tenant, label: r.label, model: r.model ?? cfg.defaultModel, ms, aborted,
    subtype: m?.subtype ?? null, turns: m?.num_turns ?? null, cost: m?.total_cost_usd ?? null,
    input: m?.usage?.input_tokens ?? 0, output: m?.usage?.output_tokens ?? 0,
    cacheRead: m?.usage?.cache_read_input_tokens ?? 0, cacheWrite: m?.usage?.cache_creation_input_tokens ?? 0,
  };
  try {
    mkdirSync(cfg.dataDir, { recursive: true });
    appendFileSync(path.join(cfg.dataDir, "usage.jsonl"), JSON.stringify(line) + "\n");
  } catch {
    /* usage is best effort */
  }
  console.log(JSON.stringify({ msg: "turn", ...line }));
}
