import { test } from "node:test";
import assert from "node:assert/strict";
import { steer } from "../src/runner.ts";

test("steer refuses unknown turns", () => {
  assert.equal(steer("nope", "ctg", "hi"), false);
});
