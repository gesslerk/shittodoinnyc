import { test } from "node:test";
import assert from "node:assert/strict";
import { copyedit, copyToCheck, buildCopyeditUser, applyCopyedit, needsCopyCheck, COPYEDIT_SCHEMA } from "../src/copyedit.js";
import { applyVerification, buildVerifyUser, draftCopy } from "../src/verify.js";
import { assemble } from "../src/assemble.js";
import { renderEmail } from "../src/render.js";
import { computeWindows } from "../src/schedule.js";

const quiet = { info() {}, warn() {}, error() {} };
const windows = computeWindows(new Date("2026-12-28T15:00:00Z"));
const cfg = { models: { curate: "m" }, effort: { curate: "high" }, timeouts: { copyeditMs: 1000 } };

const cand = (id, extra = {}) => ({
  id, title: `Event ${id}`, category: "culture", start_date: "2027-01-02", end_date: null, time_text: "8pm", anytime: false,
  venue: `Venue ${id}`, neighborhood: "Lower East Side", borough: "Manhattan", price_text: "$20", url: `https://example.com/${id}`, confidence: "verified", who: "guys", ...extra,
});
const pick = (id, extra = {}) => ({ candidate_id: id, headline: `Headline ${id}`, why: `Why ${id}`, heads_up: null, who: "guys", invite_text: `Text ${id}`, splurge: false, ...extra });

// The Dec 28, 2026 miss: the check found the print was digital, the headline and the text still said 35mm.
const dieHard = pick("c99", { headline: "Die Hard 3 on 35mm at Metrograph", why: "The most New York action movie ever made, on film.", heads_up: "Check showtimes.", invite_text: "Die Hard with a Vengeance on 35mm Saturday night. I'll grab three tickets." });
const finding = { id: "c99", status: "corrected", start_date: null, time_text: "8:15pm", price_text: null, venue: null, reader_note: "It screens on DCP, not 35mm.", copy_problem: "Headline and text say 35mm; the listing says DCP.", note: "calendar lists DCP" };
const draft = () => ({ subject: "Rebillet, Die Hard on 35mm", opener: "o", picks: [pick("c1"), dieHard], bench: [], radar: [], anytime: [], family: null, notes: "n" });
const pool = [cand("c1"), cand("c99")];
const edit = {
  subject: "Rebillet, Die Hard at Metrograph", opener: "o", notes: "n",
  items: [{ candidate_id: "c99", headline: "Die Hard 3 at Metrograph", why: "The most New York action movie ever made.", heads_up: "Check showtimes. It's a digital screening.", invite_text: "Die Hard with a Vengeance Saturday at 8:15. I'll grab three tickets.", book_by: null }],
};
const send = (curated, candidates, verification) => {
  const issue = assemble({ curated, candidates, verification, windows, issueNumber: 16 });
  return { issue, ...renderEmail(issue) };
};

test("a false claim leaves the headline, pitch, text and subject before the email is built", async () => {
  const verification = new Map([["c1", { status: "confirmed" }], ["c99", finding]]);
  const { candidates, material } = applyVerification(pool, verification);
  assert.equal(material, false, "no date moved, so the second curation pass would not have run");
  const before = send(draft(), candidates, verification);
  assert.match(before.text, /on 35mm/);

  let asked;
  const out = await copyedit({ cfg, windows, curated: draft(), candidates, verification, log: quiet, run: async (p) => ((asked = p), { text: JSON.stringify(edit) }) });
  assert.match(asked.messages[0].content, /the listing says DCP/);
  assert.match(asked.messages[0].content, /8:15pm/);
  assert.doesNotMatch(asked.messages[0].content, /\[c1\]/);
  assert.deepEqual(out.changed, ["c99"]);
  const after = send(out.curated, candidates, verification);
  for (const body of [after.html, after.text, after.issue.subject]) assert.doesNotMatch(body, /35mm/);
  assert.equal(after.issue.picks[1].heads_up, "Check showtimes. It's a digital screening.");
  assert.equal(after.issue.picks[0].headline, "Headline c1");
});

test("nothing found means no model call", async () => {
  const run = async () => assert.fail("should not be called");
  const verification = new Map([["c1", { status: "confirmed", copy_problem: null }], ["c99", { status: "unverifiable" }]]);
  const curated = draft();
  assert.equal((await copyedit({ cfg, windows, curated, candidates: pool, verification, log: quiet, run })).curated, curated);
});

test("if the copy edit fails, the email still goes out with the fact-checker's note", async () => {
  const verification = new Map([["c99", finding]]);
  const run = async () => ({ text: "{ not json" });
  const { curated, changed } = await copyedit({ cfg, windows, curated: draft(), candidates: pool, verification, log: quiet, run });
  assert.deepEqual(changed, []);
  assert.match(send(curated, pool, verification).text, /It screens on DCP, not 35mm/);
});

test("the editor cannot touch other items, add items or blank a line; an item it skips keeps its note", () => {
  const curated = { ...draft(), radar: [{ candidate_id: "r1", headline: "R", why: "w", book_by: "now", who: "guys" }] };
  const verification = new Map([["c99", finding], ["r1", { status: "corrected", time_text: "2pm", reader_note: "It is a matinee." }]]);
  const candidates = [...pool, cand("r1")];
  const { flagged } = copyToCheck(curated, candidates, verification);
  assert.deepEqual(flagged.map((f) => f.item.candidate_id), ["c99", "r1"]);
  const { curated: out } = applyCopyedit(curated, {
    subject: " ", opener: "", notes: "n",
    items: [
      { ...edit.items[0], headline: "  ", invite_text: null },
      { ...edit.items[0], candidate_id: "c1", headline: "hijacked" },
      { ...edit.items[0], candidate_id: "new" },
    ],
  }, flagged);
  assert.equal(out.subject, curated.subject);
  assert.deepEqual(out.picks.map((p) => p.candidate_id), ["c1", "c99"]);
  assert.equal(out.picks[0].headline, "Headline c1");
  assert.equal(out.picks[1].headline, dieHard.headline);
  assert.equal(out.picks[1].invite_text, dieHard.invite_text);
  assert.equal(send(out, candidates, verification).issue.radar[0].heads_up, "It is a matinee.");
});

test("what triggers a copy check", () => {
  assert.equal(needsCopyCheck({ status: "confirmed", copy_problem: "says free; it is $30" }), true);
  assert.equal(needsCopyCheck({ status: "corrected", reader_note: "Monday is sold out." }), true);
  assert.equal(needsCopyCheck({ status: "corrected", price_text: "$30" }), true);
  assert.equal(needsCopyCheck({ status: "confirmed" }), false);
  assert.equal(needsCopyCheck({ status: "contradicted", copy_problem: "x" }), false);
  assert.equal(needsCopyCheck(undefined), false);
});

test("an item cut by the last check is named so subject and opener can drop it", () => {
  const { flagged, cut } = copyToCheck(draft(), [cand("c1")], new Map([["c99", { status: "contradicted", note: "cancelled" }]]));
  assert.equal(flagged.length, 0);
  assert.match(buildCopyeditUser({ curated: draft(), flagged, cut, windows }), /# CUT\n- Die Hard 3 on 35mm/);
});

test("the fact-checker sees the draft copy, and its finding reaches the curator in words", () => {
  const text = buildVerifyUser(pool, windows, { searches: 1, fetches: 1 }, draftCopy(draft()));
  assert.match(text, /draft copy: Die Hard 3 on 35mm at Metrograph.*Text to send: Die Hard with a Vengeance on 35mm/);
  assert.match(applyVerification(pool, new Map([["c99", finding]])).changes[0], /corrected: time; .*the listing says DCP/);
  assert.match(applyVerification(pool, new Map([["c99", { status: "confirmed", copy_problem: "not free" }]])).changes[0], /copy: not free/);
});

test("every property in the output schema is required, as structured output expects", () => {
  const item = COPYEDIT_SCHEMA.properties.items.items;
  assert.deepEqual(Object.keys(item.properties).sort(), [...item.required].sort());
  assert.deepEqual(Object.keys(COPYEDIT_SCHEMA.properties).sort(), [...COPYEDIT_SCHEMA.required].sort());
});

test("a show far enough out carries its year, as it does in the email", () => {
  const far = cand("r1", { start_date: "2027-11-05" });
  const curated = { ...draft(), radar: [{ candidate_id: "r1", headline: "R", why: "w", book_by: null, who: "guys" }] };
  const { flagged, cut } = copyToCheck(curated, [far], new Map([["r1", { status: "corrected", time_text: "8pm" }]]));
  const shown = send(curated, [far], new Map()).issue.radar[0].when;
  assert.match(shown, /2027/);
  assert.ok(buildCopyeditUser({ curated, flagged, cut, windows }).includes(`CHECKED FACTS: ${shown} |`));
});
