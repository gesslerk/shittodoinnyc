import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";

/**
 * Never pay twice for the same work. Every finished model call (and the Instagram scrape)
 * is saved under a hash of exactly what was asked, so a run that follows a failed one, or a
 * real send that follows a dry run, picks up the finished stages and pays only for the rest.
 *
 * The hash covers the model, effort, prompts, tools and schema. The prompts carry today's
 * date, the profile and the archive, so a new day, an edited profile or a sent issue is a
 * different question and is asked again. FRESH=1 ignores what is saved.
 */
export const REUSE_DIR = process.env.REUSE_DIR || path.join(ROOT, ".cache", "reuse");
const MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

const isFresh = () => /^(1|true|yes|on)$/i.test(String(process.env.FRESH ?? "").trim());

export const reuseKey = (parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

const fileFor = (label, key, dir) => path.join(dir, `${label.replace(/[^a-z0-9-]+/gi, "_")}-${key}.json`);

/** The saved value, or null when there is none, it is unreadable, or FRESH is set. */
export function readSaved(label, key, { dir = REUSE_DIR } = {}) {
  if (isFresh()) return null;
  try {
    return JSON.parse(fs.readFileSync(fileFor(label, key, dir), "utf8"));
  } catch {
    return null;
  }
}

/** Best effort: failing to save must never fail the run. */
export function save(label, key, value, { dir = REUSE_DIR, log = console } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fileFor(label, key, dir), JSON.stringify(value));
  } catch (err) {
    log.warn(`[reuse] could not save ${label}: ${err.message}`);
  }
}

/** Drop anything too old to ever match again, so the folder does not grow week over week. */
export function pruneSaved({ dir = REUSE_DIR, now = Date.now() } = {}) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (now - fs.statSync(p).mtimeMs > MAX_AGE_MS) fs.rmSync(p, { force: true });
  }
}
