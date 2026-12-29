import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyBudget, buildVerifyUser } from "../src/verify.js";
import { tidyPosts, formatPostsForPrompt } from "../src/instagram.js";
import { buildLaneUser } from "../src/research.js";
import { LANES } from "../src/lanes.js";
import { computeWindows } from "../src/schedule.js";

const limits = { verifySearches: 20, verifyFetches: 24 };

test("a recheck of two items gets a small budget; a full check can still open every page", () => {
  assert.deepEqual(verifyBudget(2, limits), { searches: 4, fetches: 6 });
  assert.deepEqual(verifyBudget(19, limits), { searches: 20, fetches: 23 });
  assert.equal(verifyBudget(30, limits).fetches, 30);
});

test("lanes and the fact-checker are told their exact budget", () => {
  const windows = computeWindows(new Date("2026-12-28T15:00:00Z"));
  const budget = { searches: 7, fetches: 5 };
  const lane = LANES[0];
  assert.match(buildLaneUser({ lane, sources: [], windows, calendarExcerpt: "", feedback: "", budget }), /You have 7 searches and 5 fetches/);
  assert.match(buildVerifyUser([], windows, budget), /You have 7 searches and 5 fetches/);
});

test("collab copies, stale pinned posts and hashtag piles are dropped; events are not", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const post = (url, timestamp, caption = "party friday") => ({ account: "a", url, timestamp, caption });
  const out = tidyPosts(
    [
      post("https://www.instagram.com/p/AAA/", "2026-12-20T00:00:00Z"),
      post("https://www.instagram.com/reel/AAA/?x=1", "2026-12-20T00:00:00Z"),
      post("https://www.instagram.com/p/BBB/", "2026-12-27T00:00:00Z", "#nye at the lot, doors 9 #a #b #c #d"),
      post("https://www.instagram.com/p/OLD/", "2025-01-01T00:00:00Z"),
      post("https://www.instagram.com/p/UNK/", null),
    ],
    { daysBack: 14, now },
  );
  assert.deepEqual(out.map((p) => p.url.match(/(AAA|BBB|OLD|UNK)/)[1]).sort(), ["AAA", "BBB", "UNK"]);
  const text = formatPostsForPrompt(out);
  assert.match(text, /#nye at the lot, doors 9$/m);
});
