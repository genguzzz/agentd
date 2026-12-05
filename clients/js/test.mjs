import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { query, steer, credentialLabel, AgentdError } from "./index.js";

function fake(lines, status = 200) {
  const seen = { inputs: [], bodies: [] };
  const srv = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url.endsWith("/input")) {
      seen.inputs.push(JSON.parse(body).text);
      res.end("{}");
      return;
    }
    seen.bodies.push(JSON.parse(body));
    if (status !== 200) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "nope" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const l of lines) {
      const s = JSON.stringify(l) + "\n";
      res.write(s.slice(0, 5));
      await new Promise((r) => setTimeout(r, 5));
      res.write(s.slice(5));
    }
    res.end();
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}`, seen })));
}

test("query streams messages and steers", async () => {
  const f = await fake([{ type: "agentd_turn", id: "T1" }, { type: "system" }, { type: "result" }, { type: "agentd_end" }]);
  let turn = "";
  const got = [];
  for await (const m of query({ url: f.url, token: "t", request: { prompt: "hi", steerable: true }, onTurn: (id) => (turn = id) })) got.push(m.type);
  assert.deepEqual(got, ["system", "result"]);
  assert.equal(turn, "T1");
  assert.equal(await steer({ url: f.url, token: "t", turnId: turn, text: "more" }), true);
  assert.deepEqual(f.seen.inputs, ["more"]);
  f.srv.close();
});

test("errors", async () => {
  const f = await fake([{ type: "agentd_turn", id: "T" }, { type: "agentd_error", status: 429, error: "忙" }]);
  await assert.rejects(async () => { for await (const _ of query({ url: f.url, token: "t", request: { prompt: "x" } })); }, (e) => e instanceof AgentdError && e.status === 429 && e.message === "忙");
  f.srv.close();
  const g = await fake([], 401);
  await assert.rejects(async () => { for await (const _ of query({ url: g.url, token: "t", request: { prompt: "x" } })); }, /agentd 401/);
  g.srv.close();
  assert.equal(credentialLabel({ credential: { set: true, kind: "oauth", last4: "7gAA" } }), "订阅 …7gAA");
});
