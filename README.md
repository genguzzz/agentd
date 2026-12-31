# agentd

One Claude Agent SDK runtime for every app on the host (影库 mediahub, 书库 bookhub, OKX Helper ctg). It holds
the one credential (the owner's subscription OAuth token), sends every model request through the residential
proxy (no direct path), and queues turns across apps (one subscription, one limit). Apps keep their
conversations, memory, prompts and UI; they send `query()` options and get the SDK's messages back. Their tools
stay in the apps: each turn names MCP servers over HTTP on this host, which the CLI calls back.

```
app ──POST /v1/query (options)──▶ agentd ──CLI (credential, proxy)──▶ Anthropic
 ▲            NDJSON (SDK messages) ◀─┘          │
 └────────── MCP over HTTP on 127.0.0.1 ◀────────┘  (the app's tools for this turn)
```

## Layout

| Path | |
|---|---|
| `server/` | agentd itself (Node 22, TypeScript run directly; `@anthropic-ai/claude-agent-sdk`) |
| `clients/js/` (package root) | Node client, no dependencies: `npm i github:genguzzz/agentd#v0.1.0` → `import { query, steer, health } from "agentd"` |
| `clients/python/` | `pip install "agentd-client @ git+https://github.com/genguzzz/agentd@v0.1.0#subdirectory=clients/python"` → `from agentd_client import client, mcp` (mcp endpoint needs the `mcp` extra: starlette, uvicorn) |
| `clients/go/` | `go get github.com/genguzzz/agentd/clients/go@v0.1.0` → package `agentd` (Query, Steer, Health) and `agentd/mcp` (per-turn MCP endpoint) |

Versions: one tag per release, `vX.Y.Z` (server, JS and Python) plus `clients/go/vX.Y.Z` (Go module in a subdirectory).

## Clients

All three do the same: `query` POSTs the options and yields the SDK's messages in order (the turn id comes first,
for steering), `steer` adds a user message to a steerable turn, `health` reads the status. Tools stay in the
app: each turn registers its tools with the app's MCP endpoint (`mcp` in Python and Go; the official MCP SDK in
Node) and passes the URL in `mcpServers`; the endpoint only answers 127.0.0.1 without proxy headers and forgets
the token when the turn ends.

Apps using it: 影库 (mediahub-oss, Node client), OKX Helper (crypto-trader-go `ai/`, Python), 书库 (bookhub, Go).

## API (127.0.0.1:8795)

| Route | Auth | |
|---|---|---|
| `POST /v1/query` | tenant token | body = query options (below). Answer: NDJSON — `{"type":"agentd_turn","id"}`, then one SDK message per line, then `{"type":"agentd_end"}` or `{"type":"agentd_error","status","error"}`. Closing the request stops the turn. A full queue answers `agentd_error` 429 after `queueTimeoutMs`. |
| `POST /v1/turns/:id/input` | tenant token | `{"text"}`: a further user message for a `steerable` turn, accepted until its first result (then 409). |
| `GET /v1/health` | tenant or admin | `{ok, credential: {set, kind, length, last4}, proxy, queue}` — never the credential. |
| `GET /v1/models` | tenant or admin | `{checkedAt, models: [{line, id, name}]}`: the newest model of each line (`sonnet`, `opus`, …), checked once a day and adopted after a test turn succeeds. A query may send a line as its `model`. |
| `GET /v1/usage?days=7` | admin | per-tenant turns, tokens, cost, errors (from `data/usage.jsonl`). |
| `PUT /admin/credential` | admin | body = the new token or key (text); written to `credentialFile` (600). Rotation needs no restart. |

Query options a tenant may send (anything else is refused with 400): `prompt`, `model`, `systemPrompt`,
`tools` (only `WebSearch`, `WebFetch`, and `Skill` with `skills`), `allowedTools`, `disallowedTools`,
`mcpServers` (only `{"type":"http","url":"http://127.0.0.1:…"}`), `maxTurns` (≤ the tenant's), `thinking`,
`effort`, `resume`, `includePartialMessages`, `outputFormat`, `persistSession`, `skills` (tenants with a
`projectDir`), `steerable`, `label`. agentd always sets the environment (credential, proxy, quiet CLI),
`permissionMode: "dontAsk"`, `settingSources` (`[]`, or `["project"]` for skills), `strictMcpConfig`, `cwd`.

## Configuration

`AGENTD_CONFIG` (default `./config.json`, mode 600) — see the comment in `src/config.ts`. Per tenant: `token`,
`home` (CLAUDE_CONFIG_DIR: its session transcripts; resume needs the same home, and the cwd `home/work`, or
`projectDir` for skill turns), optional `maxTurns`, `projectDir`, `mcpOutputTokens`.

Example layout on a server: `/opt/agentd` (app/ = server/, config.json, data/credential, data/usage.jsonl,
data/tenants/*), a systemd unit running `node src/server.ts` with `AGENTD_CONFIG=/opt/agentd/config.json`, the
proxy an http proxy on loopback with a residential exit. Each app keeps its own tenant token in its env
(`AGENTD_TOKEN`).

## Deploy

A host without npm: install on another machine for its platform and copy `node_modules`:

```sh
cd server && npm ci --omit=dev --os=linux --cpu=x64 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl
tar czf - package.json package-lock.json tsconfig.json src node_modules | ssh <host> 'cd /opt/agentd/app && tar xzf -'
ssh <host> systemctl restart agentd
```

Checks after a change: `GET /v1/health`; one turn per tenant; a config pointing at a dead proxy must fail
("Connection refused"), never answer.

## Tests

`cd server && npm test` (option validation, steering) · `npm test` (JS client) ·
`cd clients/python && python3 -m pytest tests` · `cd clients/go && go test ./...`.
