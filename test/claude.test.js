import { test } from "node:test";
import assert from "node:assert/strict";
import { withRetry, capAfter, MaxTokensError } from "../src/claude.js";

const quiet = { info() {}, warn() {}, error() {} };

test("a retry after running out of tokens gets a higher cap", async () => {
  const caps = [];
  const out = await withRetry(
    (_attempt, lastErr) => {
      const cap = capAfter(32000, lastErr);
      caps.push(cap);
      if (cap === 32000) throw new MaxTokensError("curate", cap);
      return "ok";
    },
    { delayMs: 0, log: quiet },
  );
  assert.equal(out, "ok");
  assert.deepEqual(caps, [32000, 48000]);
});

test("a retry after any other failure keeps the same cap", async () => {
  const caps = [];
  await assert.rejects(
    withRetry(
      (_attempt, lastErr) => {
        caps.push(capAfter(32000, lastErr));
        throw new Error("socket hang up");
      },
      { delayMs: 0, log: quiet },
    ),
    /socket hang up/,
  );
  assert.deepEqual(caps, [32000, 32000]);
});
