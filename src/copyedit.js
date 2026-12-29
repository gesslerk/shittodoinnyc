import { runClaude, withRetry, capAfter } from "./claude.js";
import { whenText } from "./assemble.js";

/**
 * The fact-checker can prove a line of copy wrong without moving a date: "35mm" in the
 * headline when the print is digital, say. The facts join back in code, but the headline,
 * the pitch and the text to send were written before the check. This step rewrites those
 * lines. It cannot add, drop or reorder items, so nothing unchecked can enter here.
 */

const FIELDS = {
  picks: ["headline", "why", "heads_up", "invite_text"],
  bench: ["headline", "why", "heads_up", "invite_text"],
  radar: ["headline", "why", "heads_up", "book_by"],
  anytime: ["headline", "why", "heads_up"],
  family: ["headline", "why", "heads_up", "invite_text"],
};
const NULLABLE = new Set(["heads_up", "book_by"]);
const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] };

export const COPYEDIT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    subject: { type: "string" },
    opener: { type: "string" },
    notes: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          candidate_id: { type: "string" },
          headline: { type: "string" },
          why: { type: "string" },
          heads_up: { ...nullableString, description: "Practical caveats, including anything from the fact-check he needs to act on. Null if none." },
          invite_text: { ...nullableString, description: "Null if the item came without one" },
          book_by: { ...nullableString, description: "Null if the item came without one" },
        },
        required: ["candidate_id", "headline", "why", "heads_up", "invite_text", "book_by"],
      },
    },
  },
  required: ["subject", "opener", "notes", "items"],
};

const COPYEDIT_SYSTEM = `You are the copy editor for a private weekly email of things to do in New York, written to one reader by a friend who knows the city. The copy was written before the fact-check came back. Make it agree with the fact-check, and change nothing else.

Rules:
- For each item, compare every line with CHECKED FACTS and the FACT-CHECK finding. Rewrite any claim they show to be false, wherever it appears: headline, why, heads_up, invite_text, book_by. invite_text matters most, because he sends it to friends as is.
- A false claim must be gone, not hedged or contradicted a line later. If the claim was the selling point, sell the item on what is still true.
- The finding may be about an earlier draft. If a line is already right, return it word for word. Do not polish, shorten or restyle lines that hold.
- Use only the facts given here. Never add a detail that is not in them.
- He never saw the draft, so never write "corrected", "actually" or "not X as listed". State the true fact plainly.
- heads_up must keep every practical point it has now that is still true, plus anything in the finding that changes what he should do (sold out, wrong night, where to go, what it really is). Say each thing once.
- Items marked CUT are gone from the email: subject, opener and notes must not mention them.
- Fix subject, opener and notes by the same rules; otherwise return them word for word. Keep the subject under 80 characters.
- Same voice: direct, a little irreverent, short sentences, second person. Headlines eight words or fewer. invite_text is a casual text naming the day, no links. No emoji.
- Return exactly one entry per item listed, by candidate_id.`;

const sections = (curated) => [
  ...["picks", "bench", "radar", "anytime"].flatMap((s) => (curated[s] ?? []).map((item) => ({ section: s, item }))),
  ...(curated.family ? [{ section: "family", item: curated.family }] : []),
];

/** Did the fact-check find anything the written copy might now get wrong? */
export const needsCopyCheck = (v) =>
  Boolean(v && v.status !== "contradicted" && (v.copy_problem || (v.status === "corrected" && (v.reader_note || v.start_date || v.time_text || v.price_text || v.venue))));

/** The items whose copy must be checked against a finding, and the ones the fact-check removed. */
export function copyToCheck(curated, candidates, verification) {
  const byId = new Map(candidates.map((c) => [c.id, c]));
  const flagged = [];
  const cut = [];
  for (const { section, item } of sections(curated)) {
    const v = verification.get(item.candidate_id);
    if (v?.status === "contradicted") cut.push(item);
    else if (needsCopyCheck(v) && byId.has(item.candidate_id)) flagged.push({ section, item, candidate: byId.get(item.candidate_id), v });
  }
  return { flagged, cut };
}

export function buildCopyeditUser({ curated, flagged, cut, windows }) {
  const block = ({ section, item, candidate: c, v }) =>
    [
      `[${item.candidate_id}] (${section})`,
      `  CHECKED FACTS: ${whenText(c, windows.today)} | ${c.venue}, ${c.neighborhood} | price: ${c.price_text || "unknown"}`,
      `  FACT-CHECK: ${[v.copy_problem, v.reader_note, v.note].filter(Boolean).join(" ")}`,
      `  CURRENT COPY: ${JSON.stringify(Object.fromEntries(FIELDS[section].map((f) => [f, item[f] ?? null])))}`,
    ].join("\n");
  return [
    `Today is ${windows.today} (New York).`,
    "",
    "# SUBJECT, OPENER, NOTES",
    JSON.stringify({ subject: curated.subject, opener: curated.opener, notes: curated.notes }),
    "",
    `# ITEMS TO CHECK (${flagged.length})`,
    flagged.map(block).join("\n\n") || "(none)",
    ...(cut.length ? ["", "# CUT", ...cut.map((i) => `- ${i.headline}`)] : []),
    "",
    "Return JSON matching the schema.",
  ].join("\n");
}

const text = (s) => (typeof s === "string" && s.trim() ? s : null);

/**
 * Put the edited lines back. Only flagged items can change, only in the fields their section
 * has, and a blank never replaces a required line. An edited item is marked copy_checked, so
 * the fact-checker's note is not tacked on a second time; one the editor skipped keeps it.
 */
export function applyCopyedit(curated, edit, flagged) {
  const allowed = new Set(flagged.map((f) => f.item.candidate_id));
  const byId = new Map((edit.items ?? []).filter((e) => allowed.has(e?.candidate_id)).map((e) => [e.candidate_id, e]));
  const changed = new Set();
  const fix = (section) => (item) => {
    const e = byId.get(item.candidate_id);
    if (!e) return item;
    const next = { ...item, copy_checked: true };
    for (const f of FIELDS[section]) {
      const value = NULLABLE.has(f) ? text(e[f]) : (text(e[f]) ?? item[f]);
      if ((value ?? null) !== (item[f] ?? null)) changed.add(item.candidate_id);
      next[f] = value;
    }
    return next;
  };
  return {
    curated: {
      ...curated,
      subject: (text(edit.subject) ?? curated.subject).slice(0, 120),
      opener: text(edit.opener) ?? curated.opener,
      notes: text(edit.notes) ?? curated.notes,
      picks: curated.picks.map(fix("picks")),
      bench: curated.bench.map(fix("bench")),
      radar: curated.radar.map(fix("radar")),
      anytime: curated.anytime.map(fix("anytime")),
      family: curated.family ? fix("family")(curated.family) : null,
    },
    changed: [...changed],
  };
}

/** A failure here is not worth losing the email over: the draft goes out with the fact-checker's notes attached. */
export async function copyedit({ cfg, windows, curated, candidates, verification, log = console, run = runClaude }) {
  const { flagged, cut } = copyToCheck(curated, candidates, verification);
  if (!flagged.length && !cut.length) return { curated, changed: [] };
  try {
    const result = await withRetry(
      (_attempt, lastErr) =>
        run({
          model: cfg.models.curate,
          system: COPYEDIT_SYSTEM,
          messages: [{ role: "user", content: buildCopyeditUser({ curated, flagged, cut, windows }) }],
          outputSchema: COPYEDIT_SCHEMA,
          maxTokens: capAfter(24000, lastErr),
          effort: cfg.effort.curate,
          timeoutMs: cfg.timeouts.copyeditMs,
          label: "copyedit",
          log,
        }),
      { attempts: 2, label: "copyedit", log },
    );
    const out = applyCopyedit(curated, JSON.parse(result.text), flagged);
    log.info(`[copyedit] ${flagged.length} items checked against the fact-check, ${out.changed.length} rewritten${out.changed.length ? `: ${out.changed.join(", ")}` : ""}`);
    return out;
  } catch (err) {
    log.warn(`[copyedit] failed, keeping the draft copy with the fact-checker's notes: ${err.message}`);
    return { curated, changed: [] };
  }
}
