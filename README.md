# Shit To Do in NYC

A Monday 6am email of things worth leaving the house for in New York, built for exactly one reader. Not a listings feed: every issue is researched against a written taste profile, fact-checked, and written in the voice of a friend who already has the plan and a text you can forward to the group chat.

The reader profile lives in [`profile/`](profile/). Everything else is plumbing.

## What arrives

Five to seven picks for the coming Thursday to Sunday, each with the when, where, price, why it fits *you*, a heads-up, a link, and a copy-paste invite text. Then a **Book now** radar for the next six weeks, with up to two slots for strong matches going on sale as much as a year out, one or two **Anytime** places, and one **With the kid** weekend daytime pick. Bauhaus layout: blue circle for the guys, red square for date night, yellow triangle for family.

## How it works

```
Monday 06:00 New York
  │
  ├─ 0. Instagram (optional)  Apify pulls the last 14 days of posts from profile/instagram.md,
  │                            in parallel with the web lanes; only the Instagram lane waits for it
  │
  ├─ 1. Research               8 parallel Claude calls, one per lane, each with web search + web fetch
  │      music · food · culture · names · onsale · body · scenes · instagram
  │      Every lane gets the repeat ledger (which rooms and formats the last eight issues
  │      already used) and its own notes from last week (what it ran out of budget before
  │      covering), so it starts from the gaps instead of the same venue calendars
  │      → structured JSON candidates with ISO dates, URLs, confidence grades
  │
  ├─ 2. Filter + dedupe        code drops anything without a URL, outside the window, or duplicated
  │
  ├─ 3. Curate                 one Claude call chooses by candidate id and writes the copy;
  │                            dates, venues, prices and links are joined back from research in code,
  │                            so the writer cannot invent a fact. Novelty rules: one pick per venue
  │                            per issue, at most two club nights, two picks from formats not used
  │                            in the last three issues; a radar item is retired after two mentions
  │
  ├─ 4. Verify                 one Claude call re-fetches every chosen page and confirms date/venue/price;
  │                            corrections are folded into the candidate pool, contradicted items removed,
  │                            and if anything material moved the curator runs a second pass on the
  │                            corrected facts (new choices get checked too). Last, a copy editor
  │                            rewrites any line the fact-check contradicts, without touching the picks
  │
  ├─ 5. Render + send          Bauhaus HTML + plain text, via Resend or Gmail
  │
  └─ 6. Archive                archive/<date>/ is committed back to the repo, so next week
                               knows what it already recommended
```

Model: Claude Opus 5.6 for every stage, adaptive thinking, structured JSON output, server-side refusal fallbacks enabled (if the API ever declines a request, it is re-run on a fallback model automatically). `RESEARCH_MODEL=claude-sonnet-5-6` would halve the per-token price of research, at some risk to quality.

## Setup

You need three secrets in the GitHub repo. Add them at **Settings → Secrets and variables → Actions**, or from a terminal that has the `gh` CLI logged in:

```bash
gh secret set ANTHROPIC_API_KEY --repo gesslerk/shittodoinnyc
```

```bash
gh secret set RESEND_API_KEY --repo gesslerk/shittodoinnyc
```

Each command prompts for the value; nothing is stored in the repo.

**Anthropic key:** create one at https://console.anthropic.com/settings/keys.

**Email, option A (recommended): Resend.** Sign up at https://resend.com with `gesslerk@gmail.com`, create an API key. Without a verified domain, Resend only delivers to the address on the account, which is exactly the address this sends to, from `onboarding@resend.dev`. If you later verify a domain, set the repo variable `EMAIL_FROM` to something like `Shit To Do in NYC <monday@yourdomain.com>`.

**Email, option B: Gmail.** Turn on 2-step verification on the Google account, create an app password at https://myaccount.google.com/apppasswords, then set secrets `GMAIL_USER` and `GMAIL_APP_PASSWORD` instead of `RESEND_API_KEY`.

**Instagram, optional:** see below. Secret name `APIFY_TOKEN`.

### First send

Once the secrets are in, run it by hand from the **Actions** tab (Weekly email → Run workflow). Tick *dry_run* the first time: the email is built and attached to the run as an artifact instead of sent, so you can open `email.html` and judge it. Run it again without dry run to send for real. Manual runs ignore the 6am gate.

From a terminal with `gh`:

```bash
gh workflow run weekly.yml --repo gesslerk/shittodoinnyc -f dry_run=true
```

### Running locally

```bash
npm install
cp .env.example .env   # fill in ANTHROPIC_API_KEY and one email provider
```

```bash
npm run preview        # full pipeline, writes out/email.html, sends nothing
```

```bash
npm run send           # full pipeline and send
```

```bash
npm run render:sample  # just the template, from samples/sample-issue.json, no API calls
```

`npm test` runs the unit tests for the date gate, filtering, dedupe, assembly and rendering.

Node 20 or newer. The `.env` file is read only if you export it (`set -a; source .env; set +a`) or use `node --env-file=.env src/index.js`.

## Tuning it

Everything the engine knows about you is in `profile/`:

| File | What it does |
|---|---|
| `konrad.md` | The taste profile: who, when, where, what, the non-negotiables, the voice |
| `checklist.md` | 483 real names rated Netflix-style. `[x]` yes, `[-]` no, and once anything is ticked a blank means "saw it, not interested"; notes after an item are kept |
| `music.md` | The Spotify-derived music profile, by tier |
| `calendar.md` | Annual traditions by month, so the season shows up on time |
| `sources.md` | Trusted pages each lane fetches first, grouped by lane |
| `instagram.md` | Accounts the Instagram lane watches |
| `feedback.md` | Your running notes. "Loved X", "never again Y". Read every week, newest first |

Edit, commit, push. The next Monday uses it. `checklist.md` and `feedback.md` are the fastest levers: ticks and notes there outrank the prose profile.

The `names` lane hunts by person rather than by venue: a comedian working out an hour at the Bell House, a musician's side project at Baby's, an author at Greenlight, a director at a Q&A. It exists because Fred Armisen played a club-sized room and the venue-first lanes never saw it. The fights lane was cut in November 2026 after it kept padding the radar; a huge card at the Garden and the Knicks playoffs live inside the names lane now. Sources whose note says "search only" (Dice, Knockdown, Eater, Resy, Tock, the Garden's calendar) are searched by domain instead of fetched, because they block or hide their pages from the fetcher and used to eat the fetch budget every week.

The `onsale` lane reads big-room calendars months ahead through JamBase's venue pages, because the venues' own sites load empty for the fetcher. It exists because Jersey at Webster Hall went on sale five months out, past the six-week radar, and because Tim Dillon at the Beacon was inside the radar and no lane opened that calendar. Events past the radar window survive the filter only when a lane marks them `advance`, and code caps them at two radar slots per issue.

Lane briefs and search hints live in `src/lanes.js` if you want to change what a lane hunts for.

## Instagram

Most of the small, weird stuff is announced on Instagram and nowhere else, and Instagram does not let outsiders read it: pages will not load without a login and there is no API for other people's posts. Two tiers:

- **Search only (default).** The `instagram` lane runs `site:instagram.com` searches for the handles in `profile/instagram.md` and for phrases like "this saturday brooklyn". It reads captions from post metadata when it can. Partial coverage, zero setup.
- **Scraper (recommended).** With an `APIFY_TOKEN` secret, the run first pulls the last 14 days of posts from every handle in `profile/instagram.md` through Apify's Instagram Scraper (`apify/instagram-scraper`) and hands the captions to the lane as primary evidence. About $2.70 per 1,000 posts on Apify's free plan, so a full scrape of ~90 accounts (~420 posts) is a bit over a dollar. Sign up at https://apify.com, copy the token from Settings → Integrations. Scraping public Instagram is against Instagram's terms; Apify runs it on their side and you are choosing to accept that.

**The money limit.** Apify's free plan allows $5 a billing month, which is four full scrapes, not five, and a scrape that runs out of money midway stops early while still reporting success. So each run first asks Apify how much is left, splits it over the Mondays left in the billing month, and trims posts-per-account to fit (8 at most, set by `INSTAGRAM_POSTS_PER_ACCOUNT`). If nothing is left it skips the scrape and says when the allowance resets; the lane then falls back to search. Every dry run or re-run spends from the same allowance. For full coverage every week, raise the monthly limit in Apify (Settings → Billing → Limits) or move to a paid plan.

**Checking it.** Actions → Weekly email → Run workflow → tick `instagram_check`. That runs only the scrape (no Claude, no email) and prints, per handle, how many posts came back, which handles do not exist, and Apify's own log. Tick `dry_run` as well to see only the allowance, which costs nothing. Locally: `APIFY_TOKEN=... node scripts/check-instagram.js`. Every weekly run also logs the handles that returned nothing and saves them in that week's `research.json` under `instagram.silent`.

Add the accounts you actually follow for plans to `profile/instagram.md`. Some accounts can never be scraped: Instagram hides age-gated profiles (many bars and clubs) from anyone not logged in, and the check reports those as "Empty or private data".

## Schedule

GitHub Actions cron is best-effort. On the first Monday it fired six hours late, and the original design (run only in the 6am hour) threw the run away. Now the workflow has a slot every 30 minutes from 10:00 to 14:30 UTC on Mondays, which is 6:00 to 10:30am New York in summer and an hour earlier in winter. The first slot GitHub actually honors sends the issue; every later slot finds this week's issue in `archive/` and stops. Whichever slot sends, it is once a week, and a failed attempt leaves no archive entry so the next slot retries. The retry reuses whatever the failed attempt finished that day.

Manual runs (Actions tab, or `gh workflow run`) always proceed, including a second send in the same week.

GitHub disables scheduled workflows in repos with no commits for 60 days. The weekly archive commit keeps this one alive.

## Cost

Fifteen issues through December 2026 averaged about $19 recorded, all on Claude Opus 5, and took 24 to 46 minutes. Every stage now runs on Opus 5.6, whose prices put the same token usage at about $12. About 80% is the research lanes, and the biggest single line is not writing or searching but re-reading: every step of a lane reads its whole conversation again. So the savings are in fewer steps, not less research:

- **Nothing is paid for twice.** Every finished stage is saved for the day (`src/reuse.js`). A rerun after a failure, or a real send after a dry run, reuses the finished stages and pays only for what is missing. Editing a prompt or the profile, or a new day, asks again. To force a full redo, tick `fresh` on the manual run (or set `FRESH=1`).
- **Lanes know their budget** and are told to batch lookups and stop when it runs out.
- **Rechecks are sized to what is being rechecked**, not to a full fact-check.

The run log prints the actual number (`~$` on the "built" line), and `archive/<date>/run.json` has it per stage under `byStage`, failed attempts included (a call cut off mid-way counts only what it had reported by then, so treat that part as a minimum).

Levers that trade quality for money, set as repository variables: `RESEARCH_MODEL`, `CURATE_MODEL`, `VERIFY_MODEL`, and `RESEARCH_EFFORT`, `CURATE_EFFORT`, `VERIFY_EFFORT` (`medium` instead of `high`). Local runs also take `LANES=music,food`, `MAX_SEARCHES_PER_LANE` / `MAX_FETCHES_PER_LANE` and `SKIP_VERIFY=1`.

## Archive

Every sent issue is committed under `archive/<YYYY-MM-DD>/`: `issue.json` (what was sent), `email.html`, `email.txt`, `research.json` (every candidate, what was dropped and why, verification results) and `run.json` (usage and cost). The curator reads the last eight issues so main picks do not repeat.

## If something breaks

- The workflow goes red and GitHub emails you. Open the run log; each stage logs what it did.
- A single research lane failing does not stop the email; the footer says which lane was thin.
- Zero usable candidates stops the run rather than sending an empty email.
- If the copy edit after fact-checking fails, the email still goes out: the draft copy stays and the fact-checker's note is added to the heads-up.
- A pick that fails fact-checking is dropped and replaced from the bench; a pick that could not be checked ships with a "confirm before you buy" heads-up.
- `SKIP_VERIFY=1` and `LANES=music` make a cheap smoke test.
