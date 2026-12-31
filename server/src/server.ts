// agentd HTTP API (127.0.0.1 only; see README.md):
//   POST /v1/query      Bearer <tenant token>, body TurnRequest → NDJSON: {"type":"agentd_turn","id"}, one SDK message
//                       per line, then {"type":"agentd_end"} or {"type":"agentd_error","status","error"}. Closing the
//                       request stops the turn.
//   POST /v1/turns/:id/input  Bearer <tenant token>, {"text"} → a further user message for a steerable turn (409 once
//                       its first result is out)
//   GET  /v1/health     Bearer <tenant or admin token> → credential (kind/last4), proxy, queue
//   GET  /v1/models     Bearer <tenant or admin token> → the newest model of each line (models.ts); a query may name
//                       a line ("sonnet") as its model
//   GET  /v1/usage      Bearer <admin token> ?days=7 → per-tenant totals from data/usage.jsonl
//   PUT  /admin/credential  Bearer <admin token>, body = the new token/key (text) → written to credentialFile (600)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { credentialInfo, loadConfig, type Config } from "./config.ts";
import { Models } from "./models.ts";
import { HttpError, runTurn, stats, steer, validate } from "./runner.ts";

const cfg: Config = loadConfig();
const models = new Models(cfg);

function same(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: IncomingMessage): string {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

function tenantOf(req: IncomingMessage): [string, Config["tenants"][string]] | null {
  const tok = bearer(req);
  if (!tok) return null;
  for (const [id, t] of Object.entries(cfg.tenants)) if (same(tok, t.token)) return [id, t];
  return null;
}

const isAdmin = (req: IncomingMessage) => !!cfg.adminToken && same(bearer(req), cfg.adminToken);

async function body(req: IncomingMessage, max = 4 << 20): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, v: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(v));
}

async function query(req: IncomingMessage, res: ServerResponse) {
  const t = tenantOf(req);
  if (!t) throw new HttpError(401, "unknown tenant token");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await body(req));
  } catch (e) {
    throw e instanceof HttpError ? e : new HttpError(400, "body is not JSON");
  }
  const turn = validate(parsed, t[1]);
  turn.model = models.resolve(turn.model ?? cfg.defaultModel);
  const closed = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) closed.abort();
  });
  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  res.flushHeaders();
  const line = (v: unknown) => {
    if (!res.writableEnded) res.write(JSON.stringify(v) + "\n");
  };
  try {
    await runTurn(cfg, t[0], t[1], turn, closed.signal, line);
    line({ type: "agentd_end" });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    line({ type: "agentd_error", status, error: (e as Error).message });
  } finally {
    res.end();
  }
}

function usage(days: number) {
  const file = path.join(cfg.dataDir, "usage.jsonl");
  const since = Date.now() - days * 86400_000;
  const by: Record<string, { turns: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number; errors: number }> = {};
  if (!existsSync(file)) return by;
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (!l) continue;
    try {
      const u = JSON.parse(l);
      if (Date.parse(u.ts) < since) continue;
      const s = (by[u.tenant] ??= { turns: 0, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, errors: 0 });
      s.turns++;
      s.cost += u.cost ?? 0;
      s.input += u.input;
      s.output += u.output;
      s.cacheRead += u.cacheRead;
      s.cacheWrite += u.cacheWrite;
      if (u.subtype !== "success") s.errors++;
    } catch {
      /* skip a torn line */
    }
  }
  return by;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method === "POST" && url.pathname === "/v1/query") return await query(req, res);
    const input = req.method === "POST" ? /^\/v1\/turns\/([\w-]+)\/input$/.exec(url.pathname) : null;
    if (input) {
      const t = tenantOf(req);
      if (!t) throw new HttpError(401, "unknown tenant token");
      const text = (JSON.parse(await body(req, 1 << 20)) as { text?: unknown }).text;
      if (typeof text !== "string" || !text.trim()) throw new HttpError(400, "text is required");
      if (!steer(input[1], t[0], text)) throw new HttpError(409, "turn is not taking input (over, or not steerable)");
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/v1/health") {
      if (!tenantOf(req) && !isAdmin(req)) throw new HttpError(401, "unauthorized");
      return json(res, 200, { ok: credentialInfo(cfg).set, credential: credentialInfo(cfg), proxy: cfg.proxy, queue: { ...stats(), max: cfg.maxConcurrent } });
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      if (!tenantOf(req) && !isAdmin(req)) throw new HttpError(401, "unauthorized");
      return json(res, 200, models.view());
    }
    if (req.method === "GET" && url.pathname === "/v1/usage") {
      if (!isAdmin(req)) throw new HttpError(401, "unauthorized");
      return json(res, 200, usage(Number(url.searchParams.get("days") ?? 7)));
    }
    if (req.method === "PUT" && url.pathname === "/admin/credential") {
      if (!isAdmin(req)) throw new HttpError(401, "unauthorized");
      const v = (await body(req, 4096)).trim();
      if (!/^sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}$/.test(v)) throw new HttpError(400, "not an Anthropic key or OAuth token");
      writeFileSync(cfg.credentialFile, v + "\n", { mode: 0o600 });
      return json(res, 200, credentialInfo(cfg));
    }
    throw new HttpError(404, "not found");
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) json(res, status, { error: (e as Error).message });
    else res.end();
  }
});

const [host, port] = cfg.listen.split(":");
if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("agentd listens on this host only");
server.listen(Number(port), host, () => console.log(JSON.stringify({ msg: "agentd listening", listen: cfg.listen, tenants: Object.keys(cfg.tenants) })));
models.start();
