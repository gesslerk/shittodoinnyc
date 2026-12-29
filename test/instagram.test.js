import { test } from "node:test";
import assert from "node:assert/strict";
import { coverage, fetchInstagramPosts, formatPostsForPrompt, parseHandles, planBudget } from "../src/instagram.js";
import { stripLoneSurrogates } from "../src/claude.js";

const LONE_HIGH = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

test("captions are cut on code points, never inside an emoji", () => {
  const caption = "a".repeat(699) + "🔥 THIS SAT 9/19 doors 9";
  const out = formatPostsForPrompt([{ account: "x", url: "https://instagram.com/p/1/", timestamp: "2026-09-10T00:00:00Z", caption }], { maxCaption: 700 });
  assert.doesNotMatch(out, LONE_HIGH);
  assert.match(out, /🔥…/);
});

test("stripLoneSurrogates removes only unpaired halves", () => {
  assert.equal(stripLoneSurrogates("ok 🔥 fine"), "ok 🔥 fine");
  assert.equal(stripLoneSurrogates("cut \uD83D here"), "cut  here");
  assert.equal(stripLoneSurrogates("\uDE00 stray low"), " stray low");
});

test("parseHandles reads the profile format", () => {
  const h = parseHandles("# x\n- @DaikokuNYC | cars\n- not a handle\n* @thelotradio\n");
  assert.deepEqual(h, [{ handle: "daikokunyc", note: "cars" }, { handle: "thelotradio", note: "" }]);
});

const apifyCfg = (over = {}) => ({ apify: { token: "t", actor: "a~b", postsPerAccount: 8, daysBack: 14, timeoutSec: 600, usdPer1000: 2.7, ...over } });
const limits = (used, max = 5) => ({ limits: { maxMonthlyUsageUsd: max }, current: { monthlyUsageUsd: used }, monthlyUsageCycle: { startAt: "2026-12-13T00:00:00.000Z", endAt: "2027-01-12T23:59:59.999Z" } });

test("planBudget spreads what is left over the Mondays left in the billing month", () => {
  // Fresh cycle, five Mondays (Dec 14, 21, 28, Jan 4, 11): a dollar each, so trim.
  const first = planBudget({ limits: limits(0), handles: 88, cfg: apifyCfg(), now: new Date("2026-12-14T15:00:00Z") });
  assert.equal(first.skip, false);
  assert.equal(first.postsPerAccount, 5);
  assert.match(first.note, /5 Mondays to cover/);
  // Last Monday with plenty left: the full configured number, never more.
  const last = planBudget({ limits: limits(2), handles: 88, cfg: apifyCfg(), now: new Date("2027-01-11T15:00:00Z") });
  assert.equal(last.postsPerAccount, 8);
  // What actually happened on Dec 28, 2026: nothing left, two Mondays to go.
  const broke = planBudget({ limits: limits(5), handles: 88, cfg: apifyCfg(), now: new Date("2026-12-29T02:00:00Z") });
  assert.equal(broke.skip, true);
  assert.match(broke.note, /2027-01-13/);
  // No limits data: do what the config says.
  assert.deepEqual(planBudget({ limits: null, handles: 88, cfg: apifyCfg() }), { postsPerAccount: 8, skip: false, note: null });
});

test("coverage names silent handles and spots a run that was cut short", () => {
  const handles = ["a", "b", "c", "d", "e", "f"].map((handle) => ({ handle, note: "" }));
  const post = (account, via) => ({ account, via, url: "u", caption: "c" });
  const healthy = coverage(handles, [{ url: "https://www.instagram.com/f/", error: "not_found", errorDescription: "Profile does not exist" }], [post("a", "a"), post("guest", "b"), post("c", null), post("d", "d"), post("e", "e")]);
  assert.deepEqual(healthy.silent, ["f"]);
  assert.equal(healthy.errors.f, "Profile does not exist");
  assert.equal(healthy.perHandle.b, 1, "a collab post counts for the page it was found on");
  assert.equal(healthy.partial, false);
  const cut = coverage(handles, [], [post("a", "a"), post("b", "b")]);
  assert.deepEqual(cut.silent, ["c", "d", "e", "f"]);
  assert.equal(cut.partial, true);
});

test("fetchInstagramPosts skips the scrape when the Apify allowance is spent", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ data: limits(5) }), { status: 200 });
  };
  try {
    const quiet = { info() {}, warn() {} };
    const r = await fetchInstagramPosts({ cfg: apifyCfg(), profile: { instagram: "- @a | x\n- @b | y\n" }, log: quiet });
    assert.equal(r.ok, false);
    assert.match(r.error, /allowance is used up/);
    assert.equal(calls.length, 1, "no actor run is started");
    assert.match(calls[0], /users\/me\/limits/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("fetchInstagramPosts asks for the affordable number of posts and reports a short run", async () => {
  const realFetch = globalThis.fetch;
  let sent = null;
  const json = (o) => new Response(JSON.stringify(o), { status: 200 });
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/users/me/limits")) return json({ data: limits(4, 5) });
    if (u.includes("/runs?")) { sent = JSON.parse(init.body); return json({ data: { id: "R", defaultDatasetId: "D", status: "SUCCEEDED" } }); }
    if (u.includes("/actor-runs/R")) return json({ data: { status: "SUCCEEDED", statusMessage: "done" } });
    if (u.includes("/datasets/D/items")) return json([{ inputUrl: "https://www.instagram.com/a/", ownerUsername: "a", shortCode: "x1", caption: "THIS SAT", timestamp: "2026-12-27T00:00:00Z" }]);
    throw new Error(`unexpected ${u}`);
  };
  try {
    const warnings = [];
    const md = ["a", "b", "c", "d"].map((h) => `- @${h} | x`).join("\n");
    const r = await fetchInstagramPosts({ cfg: apifyCfg(), profile: { instagram: md }, log: { info() {}, warn: (m) => warnings.push(m) } });
    assert.equal(r.ok, true);
    assert.ok(sent.resultsLimit >= 2 && sent.resultsLimit <= 8);
    assert.equal(r.posts.length, 1);
    assert.equal(r.posts[0].via, "a");
    assert.equal(r.partial, true);
    assert.deepEqual(r.silent, ["b", "c", "d"]);
    assert.ok(warnings.some((w) => /cut short/.test(w)));
  } finally {
    globalThis.fetch = realFetch;
  }
});
