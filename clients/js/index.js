// agentd client for Node (README.md "Clients"): query() streams the SDK's messages of one turn, steer() adds a
// user message to a steerable turn, health() reads agentd's status. No dependencies: fetch + NDJSON.

export class AgentdError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "AgentdError";
    this.status = status;
  }
}

const base = (url) => (url || "http://127.0.0.1:8795").replace(/\/$/, "");

/** agentd's status: { ok, credential: { set, kind, length, last4 }, proxy, queue }. */
export async function health({ url, token, timeoutMs = 3000 }) {
  const r = await fetch(`${base(url)}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new AgentdError(`agentd health: HTTP ${r.status}`, r.status);
  return r.json();
}

/** "订阅 …abcd" / "API key …abcd" / "" — never the credential. */
export function credentialLabel(h) {
  const c = h?.credential;
  if (!c?.set) return "";
  return `${c.kind === "oauth" ? "订阅" : "API key"} …${c.last4 ?? ""}`;
}

/**
 * One turn: POSTs the query options (README.md "API") and yields the SDK's messages in order. onTurn(id) gets
 * the turn id (for steer()). Aborting `signal` stops the turn in agentd too.
 */
export async function* query({ url, token, request, signal, onTurn }) {
  let r;
  try {
    r = await fetch(`${base(url)}/v1/query`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new AgentdError(`agentd unreachable: ${e.message}`);
  }
  if (!r.ok || !r.body) {
    const text = await r.text().catch(() => "");
    let msg = text;
    try {
      msg = JSON.parse(text).error ?? text;
    } catch { /* plain text */ }
    throw new AgentdError(r.status === 429 ? msg : `agentd ${r.status}: ${String(msg).slice(0, 200)}`, r.status);
  }
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of r.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      if (m.type === "agentd_turn") {
        onTurn?.(m.id);
        continue;
      }
      if (m.type === "agentd_end") return;
      if (m.type === "agentd_error") throw new AgentdError(m.status === 429 ? m.error : `agentd: ${m.error}`, m.status ?? 0);
      yield m;
    }
  }
}

/** A further user message for a steerable turn; false once the turn stopped taking input. */
export async function steer({ url, token, turnId, text }) {
  const r = await fetch(`${base(url)}/v1/turns/${encodeURIComponent(turnId)}/input`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  return r.ok;
}
