/**
 * Instagram scrape health check: runs only the Apify scrape (no Claude, no email) and
 * prints what every handle in profile/instagram.md returned. Needs APIFY_TOKEN.
 *   node scripts/check-instagram.js
 * In GitHub: Actions → Weekly email → Run workflow → tick "instagram_check".
 */
import { loadConfig } from "../src/config.js";
import { loadProfile } from "../src/profile.js";
import { fetchInstagramPosts, parseHandles } from "../src/instagram.js";

const cfg = loadConfig();
const profile = loadProfile();
const handles = parseHandles(profile.instagram ?? "");
const auth = { headers: { Authorization: `Bearer ${cfg.apify.token}` } };
// Free and instant: how much of the month's Apify allowance is left. A scrape that starts
// with too little left is cut short and still reports success.
try {
  const lim = (await fetch("https://api.apify.com/v2/users/me/limits", auth).then((x) => x.json()))?.data;
  console.log(`Apify month ${lim?.monthlyUsageCycle?.startAt?.slice(0, 10)} to ${lim?.monthlyUsageCycle?.endAt?.slice(0, 10)}: used $${lim?.current?.monthlyUsageUsd?.toFixed?.(2)} of $${lim?.limits?.maxMonthlyUsageUsd}`);
  if (process.env.LIMITS_ONLY) process.exit(0);
} catch (e) {
  console.log(`could not read Apify account limits: ${e.message}`);
}
const r = await fetchInstagramPosts({ cfg, profile });
if (!r.ok) {
  console.error(`FAILED: ${r.error}`);
  process.exit(1);
}

const newest = new Map();
const owners = new Map();
for (const p of r.posts) {
  const key = p.via ?? String(p.account).toLowerCase();
  if (!newest.has(key) || String(p.timestamp) > newest.get(key)) newest.set(key, p.timestamp);
  if (!owners.has(key)) owners.set(key, new Set());
  owners.get(key).add(String(p.account).toLowerCase());
}
console.log(`\n${r.posts.length} usable posts (${r.rawItems} raw rows) from ${handles.length} handles; ${r.silent.length} silent\n`);
for (const h of handles) {
  const n = r.perHandle[h.handle] ?? 0;
  const others = [...(owners.get(h.handle) ?? [])].filter((o) => o !== h.handle);
  console.log(`${n ? "ok    " : "SILENT"} @${h.handle.padEnd(28)} ${String(n).padStart(2)} posts  ${newest.get(h.handle)?.slice(0, 10) ?? "-"}${r.errors[h.handle] ? `  ${r.errors[h.handle]}` : ""}${others.length ? `  (incl. posts owned by ${others.slice(0, 4).join(", ")})` : ""}`);
}
const unmatched = r.posts.filter((p) => !(p.via in r.perHandle) && !(String(p.account).toLowerCase() in r.perHandle));
if (unmatched.length) console.log(`\n${unmatched.length} posts could not be tied to a watched handle, e.g. ${unmatched.slice(0, 5).map((p) => `@${p.account} ${p.url}`).join(" | ")}`);
console.log(`\nfields on a raw row: ${r.rawKeys.join(", ")}`);
const undated = r.posts.filter((p) => !p.timestamp).length;
if (undated) console.log(`${undated} posts have no timestamp`);
if (r.silent.length) console.log(`\nSILENT: ${r.silent.join(", ")}`);

// Apify's own account of the run: why it stopped, what it charged, and the tail of its log.
const d = r.runInfo ?? {};
console.log(`\nApify run ${r.runId}: ${d.status} · "${r.statusMessage ?? ""}" · exit ${d.exitCode ?? "?"} · ${d.stats?.runTimeSecs ?? "?"}s · usage $${d.usageTotalUsd ?? "?"}`);
for (const k of ["chargedEventCounts", "pricingInfo", "options", "usageUsd"]) if (d[k]) console.log(`${k}: ${JSON.stringify(d[k]).slice(0, 600)}`);
try {
  const res = await fetch(`https://api.apify.com/v2/actor-runs/${r.runId}/log`, auth);
  const lines = (await res.text()).split("\n");
  const interesting = lines.filter((l) => /WARN|ERROR|limit|block|charge|budget|retry|skip|proxy|login/i.test(l));
  console.log(`\nApify log: ${lines.length} lines, ${interesting.length} warnings or limits. First 40 of those, then the last 25 lines:`);
  console.log(interesting.slice(0, 40).map((l) => l.slice(0, 300)).join("\n"));
  console.log("...");
  console.log(lines.slice(-25).map((l) => l.slice(0, 300)).join("\n"));
} catch (e) {
  console.log(`could not read the Apify log: ${e.message}`);
}
