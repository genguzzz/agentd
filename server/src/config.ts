// agentd configuration: one JSON file (AGENTD_CONFIG, default ./config.json, mode 600) plus the credential file
// it points to. Nothing else is read from the environment, so a tenant can't slip a key or proxy in.
//
// {
//   "listen": "127.0.0.1:8795",
//   "proxy": "http://127.0.0.1:3128",           // every model request goes through it; no direct path
//   "credentialFile": "/opt/agentd/data/credential",   // the OAuth token (sk-ant-oat…) or API key, one line
//   "maxConcurrent": 3,                           // turns running at once across all tenants (one subscription)
//   "queueTimeoutMs": 60000,                      // a turn waits this long for a slot, then 429
//   "defaultModel": "claude-sonnet-5",              // when a request names none
//   "tenants": {
//     "mediahub": { "token": "…", "home": "/opt/mediahub/data/ai/claude", "maxTurns": 30 },
//     "bookhub":  { "token": "…", "home": "/opt/agentd/data/tenants/bookhub" },
//     "ctg":      { "token": "…", "home": "/opt/agentd/data/tenants/ctg", "projectDir": "/opt/ctg/ai/agent" }
//   }
// }
import { readFileSync, statSync } from "node:fs";

export interface Tenant {
  token: string;
  /** CLAUDE_CONFIG_DIR / HOME of this tenant's CLI: its session transcripts live here (resume needs the same dir) */
  home: string;
  maxTurns?: number;
  /** a directory with .claude/skills: turns may then load skills (settingSources ["project"]) and run there */
  projectDir?: string;
  /** cap per MCP tool result in tokens (Claude Code truncates beyond it); default 12000 */
  mcpOutputTokens?: number;
}

export interface Config {
  listen: string;
  proxy: string;
  credentialFile: string;
  maxConcurrent: number;
  queueTimeoutMs: number;
  defaultModel?: string;
  adminToken?: string;
  tenants: Record<string, Tenant>;
  dataDir: string;
}

export function loadConfig(path = process.env.AGENTD_CONFIG ?? "config.json"): Config {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  if (!raw.proxy || !/^https?:\/\//.test(raw.proxy)) throw new Error("config.proxy must be an http(s):// proxy (the Claude runtime has no socks support, and there is no direct path)");
  if (!raw.credentialFile) throw new Error("config.credentialFile is required");
  if (!raw.tenants || !Object.keys(raw.tenants).length) throw new Error("config.tenants is empty");
  for (const [id, t] of Object.entries(raw.tenants)) {
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(id)) throw new Error(`tenant id ${id}: lower case letters, digits, dashes`);
    if (!t.token || t.token.length < 24) throw new Error(`tenant ${id}: token missing or shorter than 24 characters`);
    if (!t.home) throw new Error(`tenant ${id}: home is required`);
  }
  return {
    listen: raw.listen ?? "127.0.0.1:8795",
    proxy: raw.proxy,
    credentialFile: raw.credentialFile,
    maxConcurrent: raw.maxConcurrent ?? 3,
    queueTimeoutMs: raw.queueTimeoutMs ?? 60_000,
    defaultModel: raw.defaultModel,
    adminToken: raw.adminToken,
    tenants: raw.tenants,
    dataDir: raw.dataDir ?? "data",
  };
}

/** The credential, re-read when the file changes (rotation = rewrite the file, no restart). */
let cache: { mtime: number; value: string } | null = null;
export function credential(cfg: Config): string {
  const st = statSync(cfg.credentialFile);
  if (!cache || cache.mtime !== st.mtimeMs) cache = { mtime: st.mtimeMs, value: readFileSync(cfg.credentialFile, "utf8").trim() };
  if (!cache.value) throw new Error("credential file is empty");
  return cache.value;
}

/** "set, 108 chars, …abcd" — never the value. */
export function credentialInfo(cfg: Config): { set: boolean; kind?: string; length?: number; last4?: string; error?: string } {
  try {
    const v = credential(cfg);
    return { set: true, kind: /^sk-ant-oat/.test(v) ? "oauth" : "api_key", length: v.length, last4: v.slice(-4) };
  } catch (e) {
    return { set: false, error: (e as Error).message };
  }
}
