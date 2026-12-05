import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, HttpError } from "../src/runner.ts";

const t = { token: "x".repeat(32), home: "/tmp/agentd-test", maxTurns: 30 };
const bad = (body: unknown, re: RegExp) => assert.throws(() => validate(body, t), (e: unknown) => e instanceof HttpError && e.status === 400 && re.test(e.message));

test("accepts a mediahub-style turn", () => {
  const r = validate({
    prompt: "hi", model: "claude-sonnet-5", systemPrompt: { type: "custom", prompt: "s", snapshot: false },
    tools: ["WebSearch"], mcpServers: { mediahub: { type: "http", url: "http://127.0.0.1:8793/internal/mcp/abc", headers: { a: "b" } } },
    maxTurns: 30, effort: "medium", thinking: { type: "adaptive" }, resume: "sess", includePartialMessages: true, label: "mediahub",
  }, t);
  assert.equal(r.prompt, "hi");
});

test("refuses what agentd owns or what reaches out", () => {
  bad({ prompt: "x", env: { ANTHROPIC_API_KEY: "k" } }, /not allowed: env/);
  bad({ prompt: "x", permissionMode: "bypassPermissions" }, /not allowed/);
  bad({ prompt: "x", tools: ["Bash"] }, /only WebSearch/);
  bad({ prompt: "x", mcpServers: { a: { type: "stdio", command: "sh" } } }, /only type "http"/);
  bad({ prompt: "x", mcpServers: { a: { type: "http", url: "http://evil.example/mcp" } } }, /this host/);
  bad({ prompt: "x", maxTurns: 99 }, /maxTurns/);
  bad({ prompt: "" }, /prompt/);
});

test("skills only for a tenant with a projectDir", () => {
  bad({ prompt: "x", skills: ["perp-analysis"], tools: ["Skill"] }, /no projectDir/);
  const ctg = { ...t, projectDir: "/opt/ctg/ai/agent" };
  const r = validate({ prompt: "x", skills: ["perp-analysis"], tools: ["WebSearch", "Skill"], steerable: true, disallowedTools: ["mcp__ctg__x"],
    outputFormat: { type: "json_schema", schema: { type: "object" } }, persistSession: false }, ctg);
  assert.deepEqual(r.skills, ["perp-analysis"]);
  assert.throws(() => validate({ prompt: "x", skills: ["../etc"] }, ctg), /names only/);
  bad({ prompt: "x", tools: ["Skill"] }, /only WebSearch/);
});
