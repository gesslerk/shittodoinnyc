/**
 * Instagram coverage.
 *
 * Instagram has no public API for reading other people's posts, and its pages do not
 * load without a login, so web search alone finds only what the search index happens
 * to have. Two tiers:
 *
 *   Tier A (always on): the "instagram" research lane searches the index with
 *     site:instagram.com queries built from the handles in profile/instagram.md.
 *
 *   Tier B (when APIFY_TOKEN is set): this module pulls the last N days of posts from
 *     every handle via Apify's Instagram Scraper (actor apify/instagram-scraper) and
 *     hands the captions to the lane as primary evidence. About $2.70 per 1,000 posts on
 *     Apify's free plan, whose $5 a month covers roughly 1,850 posts. A full scrape of
 *     ~90 handles is ~420 posts, so four fit in a billing month and a fifth does not; and
 *     a run that hits the limit midway is cut short yet still reports SUCCEEDED. Hence
 *     planBudget (spread what is left over the Mondays left) and coverage (notice a short run).
 *     Scraping public Instagram pages is against Instagram's terms of use; Apify runs
 *     it on their infrastructure and you accept that trade-off by setting the token.
 */

import { stripLoneSurrogates } from "./claude.js";

const API = "https://api.apify.com/v2";

export function parseHandles(md) {
  const handles = [];
  for (const raw of md.split("\n")) {
    const m = raw.trim().match(/^[-*]\s+@([A-Za-z0-9._]+)\s*(?:\|\s*(.*))?$/);
    if (m) handles.push({ handle: m[1].toLowerCase(), note: (m[2] ?? "").trim() });
  }
  return handles;
}

const handleFromUrl = (u) => {
  const m = String(u ?? "").match(/instagram\.com\/([A-Za-z0-9._]+)\/?(?:[?#].*)?$/);
  return m ? m[1].toLowerCase() : null;
};

/**
 * Which watched handles actually produced something. A scrape can "succeed" while a
 * misspelled, renamed or private handle silently returns nothing, so every run reports
 * the quiet ones. `items` are raw Apify rows (posts and error rows), `posts` the usable ones.
 */
export function coverage(handles, items, posts) {
  const counts = new Map(handles.map((h) => [h.handle, 0]));
  for (const p of posts) {
    const key = counts.has(p.via) ? p.via : counts.has(String(p.account).toLowerCase()) ? String(p.account).toLowerCase() : null;
    if (key) counts.set(key, counts.get(key) + 1);
  }
  const errors = {};
  for (const it of items) {
    if (!it?.error) continue;
    const h = handleFromUrl(it.inputUrl ?? it.url) ?? String(it.username ?? "").toLowerCase();
    if (h) errors[h] = String(it.errorDescription ?? it.error).slice(0, 160);
  }
  const silent = handles.map((h) => h.handle).filter((h) => !counts.get(h));
  // A handle with neither posts nor an error row was never reached. A few are normal
  // (nothing posted lately); a third of the list means the run was cut short.
  const unanswered = silent.filter((h) => !errors[h]);
  const partial = handles.length > 0 && unanswered.length > handles.length / 3;
  return { perHandle: Object.fromEntries(counts), silent, errors, partial };
}

const DAY = 86400000;

/**
 * Decide how many posts per account this run can afford. `limits` is the data object of
 * Apify's GET /users/me/limits; null (the call failed) means "do not second-guess, use the
 * configured number". What is left of the month's allowance is split evenly over the
 * Mondays left in the billing cycle, so the last run of the month is as good as the first.
 * Returns { postsPerAccount, skip, note }.
 */
export function planBudget({ limits, handles, cfg, now = new Date() }) {
  const want = cfg.apify.postsPerAccount;
  const max = limits?.limits?.maxMonthlyUsageUsd;
  const used = limits?.current?.monthlyUsageUsd;
  const end = Date.parse(limits?.monthlyUsageCycle?.endAt ?? "");
  if (typeof max !== "number" || typeof used !== "number" || Number.isNaN(end)) return { postsPerAccount: want, skip: false, note: null };

  const remaining = Math.max(0, max - used);
  const resets = new Date(end + DAY).toISOString().slice(0, 10);
  // Mondays from today through the end of the cycle, counting this run.
  let runsLeft = 1;
  for (let t = now.getTime() + DAY; t <= end; t += DAY) if (new Date(t).getUTCDay() === 1) runsLeft += 1;
  const perRun = remaining / runsLeft;
  // Roughly two thirds of the per-account limit comes back: quiet accounts post less than the cap.
  const rowsPerPost = Math.max(1, handles) * 0.65;
  const affordable = Math.floor((perRun * 0.9) / (cfg.apify.usdPer1000 / 1000) / rowsPerPost);
  const money = `$${remaining.toFixed(2)} of $${max} left until ${resets}, ${runsLeft} Monday${runsLeft === 1 ? "" : "s"} to cover`;
  if (affordable < 2) {
    return { postsPerAccount: 0, skip: true, note: `Apify allowance is used up (${money}); skipping the scrape rather than paying for a cut-short one. Raise the monthly limit in Apify's billing settings, or wait for ${resets}` };
  }
  const postsPerAccount = Math.min(want, affordable);
  return { postsPerAccount, skip: false, note: `Apify allowance: ${money}; ${postsPerAccount} posts per account${postsPerAccount < want ? ` (trimmed from ${want})` : ""}` };
}

function normalizePost(item) {
  const shortCode = item.shortCode ?? item.shortcode ?? item.code ?? null;
  const url = item.url ?? (shortCode ? `https://www.instagram.com/p/${shortCode}/` : null);
  const tsRaw = item.timestamp ?? item.takenAt ?? item.takenAtTimestamp ?? null;
  let timestamp = null;
  if (typeof tsRaw === "number") timestamp = new Date(tsRaw * (tsRaw < 1e12 ? 1000 : 1)).toISOString();
  else if (typeof tsRaw === "string" && !Number.isNaN(Date.parse(tsRaw))) timestamp = new Date(tsRaw).toISOString();
  const account = item.ownerUsername ?? item.username ?? item.owner?.username ?? (item.inputUrl ? item.inputUrl.replace(/^https?:\/\/(www\.)?instagram\.com\//, "").replace(/\/.*$/, "") : "unknown");
  const caption = stripLoneSurrogates(String(item.caption ?? item.text ?? item.title ?? "")).replace(/\s+/g, " ").trim();
  const via = handleFromUrl(item.inputUrl);
  return { account, via, url, timestamp, caption, location: item.locationName ?? item.location?.name ?? null, type: item.type ?? item.productType ?? null };
}

async function apify(path, { token, method = "GET", body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Apify ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/**
 * Returns { posts, ok, error, accounts, silent, errors, perHandle, partial, budget }. Never throws: an Instagram failure must not
 * stop the rest of the email, so problems are reported and the lane falls back to search.
 */
export async function fetchInstagramPosts({ cfg, profile, log = console, sleepMs = 10000 }) {
  const handles = parseHandles(profile.instagram ?? "");
  const base = { posts: [], ok: false, error: null, accounts: handles.length, silent: [], errors: {}, perHandle: {}, partial: false, budget: null };
  if (!cfg.apify.token) return { ...base, error: "APIFY_TOKEN not set; Instagram lane will rely on search only" };
  if (!handles.length) return { ...base, error: "profile/instagram.md lists no handles" };

  const started = Date.now();
  try {
    const limits = await apify("/users/me/limits", { token: cfg.apify.token }).then((r) => r?.data ?? null, () => null);
    const plan = planBudget({ limits, handles: handles.length, cfg });
    base.budget = plan.note;
    if (plan.note) log.info(`[instagram] ${plan.note}`);
    if (plan.skip) return { ...base, error: plan.note };
    const input = {
      directUrls: handles.map((h) => `https://www.instagram.com/${h.handle}/`),
      resultsType: "posts",
      resultsLimit: plan.postsPerAccount,
      onlyPostsNewerThan: `${cfg.apify.daysBack} days`,
      addParentData: false,
    };
    const run = await apify(`/actors/${cfg.apify.actor}/runs?timeout=${cfg.apify.timeoutSec}&waitForFinish=60`, { token: cfg.apify.token, method: "POST", body: input });
    const runId = run?.data?.id;
    const datasetId = run?.data?.defaultDatasetId;
    if (!runId || !datasetId) throw new Error(`unexpected run response: ${JSON.stringify(run).slice(0, 200)}`);
    log.info(`[instagram] Apify run ${runId} started for ${handles.length} accounts`);

    const deadline = Date.now() + (cfg.apify.timeoutSec + 60) * 1000;
    let status = run.data.status;
    while (!["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(status)) {
      if (Date.now() > deadline) throw new Error(`run ${runId} did not finish within ${cfg.apify.timeoutSec}s (status ${status})`);
      await new Promise((r) => setTimeout(r, sleepMs));
      const poll = await apify(`/actor-runs/${runId}`, { token: cfg.apify.token });
      status = poll?.data?.status ?? status;
    }
    if (status !== "SUCCEEDED") throw new Error(`run ${runId} ended with status ${status}`);
    const final = await apify(`/actor-runs/${runId}`, { token: cfg.apify.token }).catch(() => null);
    const statusMessage = final?.data?.statusMessage ?? null;

    const items = [];
    for (let offset = 0; ; offset += 1000) {
      const page = await apify(`/datasets/${datasetId}/items?format=json&clean=true&limit=1000&offset=${offset}`, { token: cfg.apify.token });
      if (!Array.isArray(page) || !page.length) break;
      items.push(...page);
      if (page.length < 1000) break;
    }
    const posts = items
      .filter((it) => !it?.error)
      .map(normalizePost)
      .filter((p) => p.url && p.caption)
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    log.info(`[instagram] ${posts.length} posts from ${new Set(posts.map((p) => p.account)).size} accounts in ${Math.round((Date.now() - started) / 1000)}s`);
    const cov = coverage(handles, items, posts);
    if (cov.partial) log.warn(`[instagram] the scrape looks cut short: Apify said ${status}${statusMessage ? ` ("${statusMessage}")` : ""} but ${cov.silent.length} of ${handles.length} handles came back with nothing. The usual cause is the monthly Apify allowance running out mid-run`);
    if (cov.silent.length) log.warn(`[instagram] no posts from ${cov.silent.length} of ${handles.length} watched handles: ${cov.silent.map((h) => `@${h}${cov.errors[h] ? ` (${cov.errors[h]})` : ""}`).join(", ")}`);
    return { ...base, posts, ok: true, ...cov, runId, statusMessage, runInfo: final?.data ?? null, rawItems: items.length, rawKeys: Object.keys(items[0] ?? {}) };
  } catch (err) {
    log.warn(`[instagram] ${err.message}`);
    return { ...base, error: err.message };
  }
}

/** Compact text block for the research prompt. Captions are trimmed so a long run stays cheap. */
export function formatPostsForPrompt(posts, { maxCaption = 700 } = {}) {
  return posts
    .map((p) => {
      const when = p.timestamp ? p.timestamp.slice(0, 10) : "date unknown";
      const chars = Array.from(p.caption); // code points, so an emoji is never split in half
      const cap = chars.length > maxCaption ? `${chars.slice(0, maxCaption).join("")}…` : p.caption;
      const via = p.via && p.via !== String(p.account).toLowerCase() ? ` (on @${p.via}'s page)` : "";
      return `@${p.account}${via} · posted ${when}${p.location ? ` · ${p.location}` : ""} · ${p.url}\n${cap}`;
    })
    .join("\n\n");
}
