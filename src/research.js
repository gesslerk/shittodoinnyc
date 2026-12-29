import { LANES, CANDIDATES_SCHEMA } from "./lanes.js";
import { runClaude, webTools, toolBudgetNote, withRetry, capAfter, mergeUsage, emptyUsage } from "./claude.js";
import { calendarForMonths } from "./profile.js";
import { isISODate, fromISO } from "./schedule.js";
import { parseHandles, formatPostsForPrompt } from "./instagram.js";

const RESEARCH_SYSTEM_PREFIX = `You are the research desk for a private weekly email called "Shit To Do in NYC." It goes to exactly one reader. Your job in this call is to find real, current, bookable things in New York City that match him, and to report them as structured candidates with sources.

You have web_search and web_fetch. Use them aggressively:
- The trusted sources are a floor, not the job. Fetch only as many of them as the lane message allows, choosing the ones most likely to carry something new, then spend most of your searches on what they do not carry: specific names, formats and neighborhoods, the things that never make a venue calendar. Fetch the organizer page for anything promising so you can read the real date, time, venue and price.
- After eight issues the reader's complaint is that the email got predictable. The rooms and formats he has been sent lately are listed in the lane message; look past them. The find he wants most is the one he would not have made by reading a venue calendar himself: a name he knows in a room he does not expect, a format he has never been sent.
- Mark confidence honestly. "verified" only when you read the organizer's or ticketing page and the details match. Never mark a search snippet as verified.
- Only report events inside the date windows you are given, or undated "anytime" places. Anything already past is worthless. The ON-SALE WINDOW is the far one: an event there needs advance=true, and only a strong match to his taste with tickets on sale or about to be earns it.
- Never invent an event, a date, a price or a URL. If you cannot find a real page, leave the item out.
- The url field must be the specific event or ticketing page, not a homepage, whenever one exists.
- Quality over volume. Twelve real, verified, well-matched candidates beat forty maybes. But do not stop early if there is more to find; use your search and fetch budget.
- Write the "fit" field for this specific reader, referencing his profile, not generic praise.

Reader profile follows. Read it closely; it is the whole point.`;

export function buildResearchSystem(profile) {
  return [
    RESEARCH_SYSTEM_PREFIX,
    "",
    "# PROFILE",
    profile.konrad,
    "",
    "# MUSIC PROFILE",
    profile.music,
    ...(profile.checklist ? ["", "# HIS OWN TICKS (profile/checklist.md; the newest word on his taste)", profile.checklist] : []),
  ].join("\n");
}

/** A source whose note says "search only" blocks or hides its page from the fetcher; search it instead of burning a fetch. */
export const isSearchOnly = (s) => /\bsearch[- ]only\b/i.test(s?.note ?? "");

export function buildLaneUser({ lane, sources, windows, calendarExcerpt, feedback, instagramPosts = [], instagramHandles = [], instagramMissed = [], ledgerText = "", laneMemory = null, budget = { searches: lane.maxSearches, fetches: lane.maxFetches } }) {
  const line = (s) => `- ${s.name}: ${s.url}${s.note ? ` (${s.note})` : ""}`;
  const fetchable = sources.filter((s) => !isSearchOnly(s));
  const searchOnly = sources.filter(isSearchOnly);
  const trustedFetches = Math.max(4, Math.floor(budget.fetches / 2));
  const sourceLines = fetchable.length ? fetchable.map(line).join("\n") : "- (no trusted sources listed for this lane; rely on search)";
  const searchOnlyBlock = searchOnly.length
    ? ["# SEARCH-ONLY SOURCES (these block or hide their pages from the fetcher; do not fetch them, search them with site:<domain>)", searchOnly.map(line).join("\n"), ""].join("\n")
    : "";

  const instagramBlock =
    lane.id !== "instagram"
      ? ""
      : instagramPosts.length
        ? [
            `# INSTAGRAM POSTS FROM THE LAST TWO WEEKS (${instagramPosts.length} posts, primary evidence)`,
            formatPostsForPrompt(instagramPosts),
            "",
            ...(instagramMissed.length
              ? [
                  `# ACCOUNTS WITH NO POSTS IN THE SCRAPE THIS WEEK (${instagramMissed.length})`,
                  "Either they posted nothing or the scraper could not read them (age-gated, private, or the run was cut short), so their absence above is not evidence of a quiet week. Spend a few searches on the ones most likely to have a dated event (by name, or site:instagram.com plus the handle):",
                  instagramMissed.map((h) => `@${h}`).join(", "),
                  "",
                ]
              : []),
          ].join("\n")
        : [
            "# NO SCRAPED POSTS THIS WEEK: SEARCH THE INDEX INSTEAD",
            "Accounts to target with site:instagram.com searches:",
            instagramHandles.map((h) => `- @${h.handle}${h.note ? ` (${h.note})` : ""}`).join("\n") || "- (none listed)",
            "",
          ].join("\n");

  return [
    `# LANE: ${lane.name}`,
    "",
    lane.brief,
    "",
    "# DATES",
    `Today is ${windows.todayLabel} (${windows.today}), New York time.`,
    `THIS WINDOW (the main picks): ${windows.thisWindow.start} through ${windows.thisWindow.end}. Days: ${windows.days.join(", ")}.`,
    `RADAR WINDOW (things that need booking now): ${windows.radar.start} through ${windows.radar.end}.`,
    ...(windows.onSale ? [`ON-SALE WINDOW (strong taste matches only, tickets on sale now or soon; set advance=true): ${windows.onSale.start} through ${windows.onSale.end}.`] : []),
    "Set start_date and end_date as YYYY-MM-DD. Undated places get anytime=true and null dates.",
    "",
    "# SEASON NOTES FROM HIS ANNUAL CALENDAR",
    calendarExcerpt || "(none for these months)",
    "",
    instagramBlock,
    `# TRUSTED SOURCES (fetch at most ${trustedFetches} of these, the ones most likely to carry something new; search the rest by name)`,
    sourceLines,
    "",
    searchOnlyBlock,
    ledgerText ? `# ROOMS AND FORMATS HE HAS ALREADY BEEN SENT (look beyond these; a repeat needs a reason)\n${ledgerText}\n` : "",
    laneMemory?.notes ? `# WHAT THIS LANE COULD NOT COVER LAST WEEK (${laneMemory.date}); start from these gaps\n${laneMemory.notes.slice(0, 1500)}\n` : "",
    "# SEARCH IDEAS (adapt the wording to the actual dates; add your own)",
    lane.hints.map((h) => `- ${h}`).join("\n"),
    "",
    feedback ? `# RECENT FEEDBACK FROM THE READER\n${feedback}\n` : "",
    toolBudgetNote(budget),
    "",
    "# OUTPUT",
    "Return JSON matching the schema: a candidates array plus notes. Aim for 10 to 25 candidates for this lane, across both windows, with the anytime places included when they are genuinely new or special. Put the most exciting, best-verified items first.",
  ].join("\n");
}

const norm = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Keep only candidates the curator can actually use. Returns { kept, dropped }. */
export function filterCandidates(raw, windows) {
  const kept = [];
  const dropped = [];
  const today = fromISO(windows.today);
  const radarEnd = fromISO(windows.radar.end);
  const onSaleEnd = windows.onSale ? fromISO(windows.onSale.end) : radarEnd;
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const reasons = [];
    if (!/^https?:\/\//i.test(c.url ?? "")) reasons.push("no url");
    if (!c.title || !norm(c.title)) reasons.push("no title");
    if (!c.anytime) {
      if (c.start_date && !isISODate(c.start_date)) reasons.push("bad start_date");
      if (c.end_date && !isISODate(c.end_date)) reasons.push("bad end_date");
      if (!c.start_date && !c.recurring) reasons.push("dated item without a date");
      const first = c.start_date && isISODate(c.start_date) ? fromISO(c.start_date) : null;
      const last = c.end_date && isISODate(c.end_date) ? fromISO(c.end_date) : first;
      if (last && last < today) reasons.push("already happened");
      if (first && first > onSaleEnd) reasons.push("beyond on-sale window");
      else if (first && first > radarEnd && !c.advance) reasons.push("beyond radar window");
    }
    if (reasons.length) dropped.push({ title: c.title, url: c.url, lane: c.lane, reasons });
    else kept.push(c);
  }
  return { kept, dropped };
}

/** Collapse duplicates across lanes: same URL, or same normalized title on the same date. */
export function dedupeCandidates(list) {
  const rank = { verified: 3, likely: 2, unverified: 1 };
  const keysOf = (c) => [`url:${String(c.url).replace(/\/+$/, "").toLowerCase()}`, `t:${norm(c.title)}|${c.start_date ?? "any"}`];
  const byKey = new Map();
  for (const c of list) {
    const members = new Set([c, ...keysOf(c).map((k) => byKey.get(k)).filter(Boolean)]);
    let winner = c;
    for (const m of members) if ((rank[m.confidence] ?? 0) > (rank[winner.confidence] ?? 0)) winner = m;
    winner.tags = [...new Set([...members].flatMap((m) => m.tags ?? []))];
    winner.lanes = [...new Set([...members].flatMap((m) => m.lanes ?? [m.lane]))];
    for (const m of members) for (const k of keysOf(m)) byKey.set(k, winner);
  }
  return [...new Set(byKey.values())];
}

/**
 * Two lanes reporting the same event (same venue, same opening words of the title) on
 * different dates means at least one is wrong. Flag both so the curator distrusts the
 * date and the fact-checker resolves it explicitly.
 */
export function flagDateConflicts(list) {
  const groups = new Map();
  for (const c of list) {
    if (c.anytime || !c.start_date) continue;
    const words = norm(c.title).split(" ").filter((w) => w.length > 2);
    const key = `${norm(c.venue)}|${words.slice(0, 2).join(" ")}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  let flagged = 0;
  for (const members of groups.values()) {
    const dates = [...new Set(members.map((m) => m.start_date))].sort();
    if (dates.length < 2) continue;
    for (const m of members) m.date_conflict = dates;
    flagged += members.length;
  }
  return flagged;
}

export async function runLane({ lane, cfg, profile, windows, instagramPosts, instagramMissed = [], ledgerText = "", laneMemory = null, log }) {
  const budget = {
    searches: Math.min(lane.maxSearches, cfg.limits.searchesPerLane * 2),
    fetches: Math.min(lane.maxFetches, cfg.limits.fetchesPerLane * 2),
  };
  const system = buildResearchSystem(profile);
  const user = buildLaneUser({
    lane,
    sources: profile.sources[lane.id] ?? [],
    windows,
    calendarExcerpt: calendarForMonths(profile.calendar, windows.months),
    feedback: profile.feedback,
    instagramPosts,
    instagramMissed,
    instagramHandles: parseHandles(profile.instagram ?? ""),
    ledgerText,
    laneMemory,
    budget,
  });
  const started = Date.now();
  const result = await withRetry(
    (_attempt, lastErr) =>
      runClaude({
        model: cfg.models.research,
        system,
        messages: [{ role: "user", content: user }],
        tools: webTools(budget),
        outputSchema: CANDIDATES_SCHEMA,
        // Only a ceiling, not a target. Hitting it throws away a whole lane of paid research, so leave room.
        maxTokens: capAfter(48000, lastErr),
        effort: cfg.effort.research,
        timeoutMs: cfg.timeouts.laneMs,
        label: `research:${lane.id}`,
        log,
      }),
    { attempts: 2, label: `research:${lane.id}`, log },
  );
  const parsed = JSON.parse(result.text);
  const candidates = (parsed.candidates ?? []).map((c) => ({ ...c, lane: lane.id }));
  log.info(
    `[research:${lane.id}] ${candidates.length} candidates, ${result.usage.searches} searches, ${result.usage.fetches} fetches, ${Math.round((Date.now() - started) / 1000)}s`,
  );
  return { lane: lane.id, candidates, notes: parsed.notes ?? "", usage: result.usage, servedBy: result.servedBy };
}

/**
 * Run every lane in parallel. A failed lane is logged and skipped; the run continues
 * with whatever the other lanes found, and the failure is recorded for the email footer.
 */
export async function runResearch({ cfg, profile, windows, instagramPosts = [], instagramMissed = [], ledgerText = "", laneMemory = {}, log = console }) {
  const lanes = LANES.filter((l) => !cfg.lanes || cfg.lanes.includes(l.id));
  // instagramPosts may be a promise: the six web lanes start immediately and only the
  // Instagram lane waits for the scrape to finish.
  const posts = Promise.resolve(instagramPosts).then((p) => (Array.isArray(p) ? p : []));
  const missed = Promise.resolve(instagramMissed).then((m) => (Array.isArray(m) ? m : []), () => []);
  const settled = await Promise.allSettled(
    lanes.map((lane) =>
      lane.id === "instagram"
        ? Promise.all([posts, missed]).then(([p, m]) => runLane({ lane, cfg, profile, windows, instagramPosts: p, instagramMissed: m, ledgerText, laneMemory: laneMemory[lane.id] ?? null, log }))
        : runLane({ lane, cfg, profile, windows, instagramPosts: [], ledgerText, laneMemory: laneMemory[lane.id] ?? null, log }),
    ),
  );

  const laneReports = [];
  const raw = [];
  for (const [i, s] of settled.entries()) {
    const lane = lanes[i];
    if (s.status === "fulfilled") {
      laneReports.push({ lane: lane.id, ok: true, count: s.value.candidates.length, notes: s.value.notes, usage: s.value.usage, servedBy: s.value.servedBy });
      raw.push(...s.value.candidates);
    } else {
      log.error(`[research:${lane.id}] failed: ${s.reason?.message ?? s.reason}`);
      laneReports.push({ lane: lane.id, ok: false, count: 0, error: String(s.reason?.message ?? s.reason), usage: emptyUsage() });
    }
  }

  const { kept, dropped } = filterCandidates(raw, windows);
  const deduped = dedupeCandidates(kept).map((c, i) => ({ id: `c${i + 1}`, ...c }));
  const conflicts = flagDateConflicts(deduped);
  log.info(`[research] ${raw.length} raw, ${dropped.length} dropped, ${deduped.length} usable candidates${conflicts ? `, ${conflicts} with date conflicts across sources` : ""}`);
  if (dropped.length) log.info(`[research] dropped: ${dropped.map((d) => `${d.title} (${d.reasons.join(", ")})`).join("; ")}`);

  return { candidates: deduped, laneReports, dropped, usage: mergeUsage(...laneReports.map((r) => r.usage)) };
}
