import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, newest } from "../src/models.ts";

const m = (id: string, line: string | null, created_at: string, lifecycle = "active") => ({ id, line, created_at, lifecycle, display_name: "Claude " + id });

test("newest active model per line", () => {
  const got = newest([m("s5", "sonnet", "2026-06-29T00:00:00Z"), m("s6", "sonnet", "2026-12-21T00:00:00Z"), m("s7", "sonnet", "2027-01-01T00:00:00Z", "deprecated"),
    m("o5", "opus", "2026-09-21T00:00:00Z"), m("x", null, "2027-01-01T00:00:00Z")]);
  assert.deepEqual(got.map((x) => [x.line, x.id, x.name]), [["sonnet", "s6", "s6"], ["opus", "o5", "o5"]]);
});

test("a new model is adopted only when it works; an unchanged one is not tried again", async () => {
  const cur = [{ line: "sonnet", id: "s5", name: "s5" }, { line: "opus", id: "o5", name: "o5" }];
  const found = [{ line: "sonnet", id: "s6", name: "s6" }, { line: "opus", id: "o5", name: "o5" }];
  const tried: string[] = [];
  const ids = async (ok: boolean) => (await advance(cur, found, async (id) => (tried.push(id), ok))).map((x) => x.id);
  assert.deepEqual(await ids(false), ["s5", "o5"]);
  assert.deepEqual(await ids(true), ["s6", "o5"]);
  assert.deepEqual(tried, ["s6", "s6"]);
});
