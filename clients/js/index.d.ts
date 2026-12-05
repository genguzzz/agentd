export declare class AgentdError extends Error {
  status: number;
  constructor(message: string, status?: number);
}

export interface Health {
  ok: boolean;
  credential: { set: boolean; kind?: "oauth" | "api_key"; length?: number; last4?: string; error?: string };
  proxy: string;
  queue: { running: number; waiting: number; max: number };
}

/** Query options a tenant may send (server/src/runner.ts TurnRequest; README.md "API"). */
export interface TurnRequest {
  prompt: string;
  label?: string;
  model?: string;
  systemPrompt?: string | { type: "custom"; prompt: string; snapshot?: boolean } | { type: "preset"; preset: "claude_code"; append?: string };
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  mcpServers?: Record<string, { type: "http"; url: string; headers?: Record<string, string> }>;
  maxTurns?: number;
  thinking?: { type: "adaptive"; display?: "summarized" | "omitted" } | { type: "disabled" } | { type: "enabled"; budgetTokens?: number };
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  resume?: string;
  includePartialMessages?: boolean;
  outputFormat?: { type: "json_schema"; schema: Record<string, unknown> };
  persistSession?: boolean;
  skills?: string[];
  steerable?: boolean;
}

export declare function health(o: { url?: string; token: string; timeoutMs?: number }): Promise<Health>;
export declare function credentialLabel(h: Health | null | undefined): string;
/** Yields the Claude Agent SDK's messages (SDKMessage) of one turn. */
export declare function query(o: { url?: string; token: string; request: TurnRequest; signal?: AbortSignal; onTurn?: (id: string) => void }): AsyncGenerator<any>;
export declare function steer(o: { url?: string; token: string; turnId: string; text: string }): Promise<boolean>;
