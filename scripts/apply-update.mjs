// Apply verified price changes from a crawl report to data/prices.json.
// Used by the daily GitHub Action (.github/workflows/daily-refresh.yml)
// and by the daily Muse run. This script is the ONLY writer of
// data/prices.json in the automated path, and it is deliberately strict:
//
//  - It only touches a price when the crawler reported that provider as
//    "changed" AND recorded exactly ONE candidate replacement amount for
//    the missing token. Multiple candidates, or none, means "needs a
//    human" — the price is left alone and logged as skipped.
//  - It only replaces the exact old token inside the plan's us_price
//    string (e.g. "$7" inside "$7/user/mo annual; $8.40 flexible").
//    Plans whose price lives only in a notes field (Claude Max/Ultra,
//    Perplexity Max) are never auto-updated.
//  - Google AI is never in a crawl report as "changed" (always unknown),
//    so it can never be auto-updated here.
//  - It writes prices.json when at least one price actually changed, or
//    when meta.last_checked needs stamping: every crawl that actually
//    checked at least one provider (status changed/unchanged) stamps
//    meta.last_checked to today's UTC date, so the site shows when the
//    checker last ran even when no price moved. A crawl where every
//    provider came back unknown does not stamp — nothing was verified.
//
// Usage: node scripts/apply-update.mjs [--report <path>] [--prices <path>]
//   Defaults: scripts/crawl-report.json and data/prices.json.
//   Writes scripts/apply-report.json with what was applied / skipped.
//   Exit 0 always (a skipped change is not a failure); prints a summary.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_REPORT = join(ROOT, "scripts", "crawl-report.json");
const DEFAULT_PRICES = join(ROOT, "data", "prices.json");
const DEFAULT_OUT = join(ROOT, "scripts", "apply-report.json");

// (provider, crawler label) -> where the price lives in prices.json.
// `section` is the key under plans, `plan` the plan name, and `token`
// the exact old price string to replace inside us_price.
const MAPPINGS = [
  { provider: "chatgpt", label: "Go", section: "chatgpt", plan: "Go", token: "$8" },
  { provider: "chatgpt", label: "Plus", section: "chatgpt", plan: "Plus", token: "$20" },
  { provider: "chatgpt", label: "Pro", section: "chatgpt", plan: "Pro", token: "$100" },
  { provider: "chatgpt", label: "Business", section: "chatgpt", plan: "Business / Team", token: "$25" },
  { provider: "workspace", label: "Business Starter", section: "gemini_workspace", plan: "Business Starter", token: "$7" },
  { provider: "workspace", label: "Business Standard", section: "gemini_workspace", plan: "Business Standard", token: "$14" },
  { provider: "workspace", label: "Business Plus", section: "gemini_workspace", plan: "Business Plus", token: "$22" },
  { provider: "claude", label: "Pro", section: "other", plan: "Claude Pro", token: "$20" },
  { provider: "perplexity", label: "Pro monthly", section: "other", plan: "Perplexity Pro", token: "$20" },
  { provider: "perplexity", label: "Pro annual", section: "other", plan: "Perplexity Pro", token: "$17" },
  { provider: "microsoft", label: "Microsoft 365 Premium", section: "other", plan: "Microsoft 365 Premium (Copilot)", token: "$19.99" },
];

function parseArgs(argv) {
  const out = { reportPath: DEFAULT_REPORT, pricesPath: DEFAULT_PRICES, outPath: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--report" && argv[i + 1]) out.reportPath = argv[++i];
    else if (argv[i] === "--prices" && argv[i + 1]) out.pricesPath = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) out.outPath = argv[++i];
  }
  return out;
}

// Match "$20" but not "$200" or "$20.99".
function tokenRegex(token) {
  const escaped = token.replace("$", "\\$").replace(".", "\\.");
  return new RegExp(`${escaped}(?![0-9.])`);
}

function main() {
  const { reportPath, pricesPath, outPath } = parseArgs(process.argv.slice(2));
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const prices = JSON.parse(readFileSync(pricesPath, "utf8"));
  const today = new Date().toISOString().slice(0, 10);

  const applied = [];
  const skipped = [];

  for (const p of report.providers || []) {
    if (p.status !== "changed") continue;
    for (const prop of p.proposed || []) {
      const mapping = MAPPINGS.find(m => m.provider === p.provider && m.label === prop.label);
      if (!mapping) {
        skipped.push({ provider: p.provider, label: prop.label, reason: "no price mapping (price lives in notes or has no clean token) — needs a human" });
        continue;
      }
      if (!prop.candidates || prop.candidates.length !== 1) {
        skipped.push({ provider: p.provider, label: prop.label, reason: `expected exactly 1 candidate amount, got ${prop.candidates ? prop.candidates.length : 0} — ambiguous, needs a human` });
        continue;
      }
      const [candidate] = prop.candidates;
      if (candidate === prop.old_token) {
        skipped.push({ provider: p.provider, label: prop.label, reason: "candidate equals the old token — no change" });
        continue;
      }
      const plan = (prices.plans[mapping.section] || []).find(x => x.plan === mapping.plan);
      if (!plan || typeof plan.us_price !== "string" || !tokenRegex(mapping.token).test(plan.us_price)) {
        skipped.push({ provider: p.provider, label: prop.label, reason: "old token not found in the plan's us_price — baseline drifted, needs a human" });
        continue;
      }
      const oldPrice = plan.us_price;
      plan.us_price = plan.us_price.replace(tokenRegex(mapping.token), candidate);
      applied.push({ provider: p.provider, plan: mapping.plan, old_us_price: oldPrice, new_us_price: plan.us_price, source: p.url });
    }
  }

  // App Store cheapest-region feed: merge report.appstore_cheapest
  // into prices.appstore_cheapest. This section is source-labelled
  // Apple in-app prices, kept apart from web prices and the manual
  // country tables. A cheapest-country or local-price change is
  // recorded in summary.appstore_changes for the weekly report to
  // verify; USD-only FX drift updates silently. Plans missing from
  // the feed (fetch error) keep their previous values.
  const appstoreChanges = [];
  let appstoreDirty = false;
  const feed = report.appstore_cheapest;
  if (feed && feed.plans && Object.keys(feed.plans).length > 0) {
    const prevSection = prices.appstore_cheapest || {};
    const prevPlans = prevSection.plans || {};
    const nextPlans = { ...prevPlans };
    for (const [key, incoming] of Object.entries(feed.plans)) {
      const prev = prevPlans[key];
      if (!prev || prev.country_code !== incoming.country_code || prev.local !== incoming.local) {
        appstoreChanges.push({
          key,
          plan: incoming.plan,
          period: incoming.period,
          old: prev ? { country: prev.country, local: prev.local, usd: prev.usd } : null,
          new: { country: incoming.country, local: incoming.local, usd: incoming.usd },
          source_url: incoming.source_url,
        });
        appstoreDirty = true;
      } else if (prev.usd !== incoming.usd || prev.regions !== incoming.regions) {
        appstoreDirty = true; // FX/coverage refresh, not a price change
      }
      nextPlans[key] = incoming;
    }
    prices.appstore_cheapest = {
      checked_at: feed.checked_at,
      source: feed.source,
      source_note: feed.source_note,
      plans: nextPlans,
    };
  }

  const checkedAny = (report.providers || []).some(p => p.status === "changed" || p.status === "unchanged");
  const summary = { checked_at: report.checked_at, applied, skipped, appstore_changes: appstoreChanges, appstore_errors: feed?.errors || [], wrote_prices: false, stamped_last_checked: false, last_checked: prices.meta?.last_checked || null };
  if (applied.length > 0 || appstoreChanges.length > 0 || (checkedAny && prices.meta?.last_checked !== today)) {
    prices.meta.last_checked = today;
    summary.last_checked = today;
    summary.stamped_last_checked = checkedAny;
    summary.wrote_prices = true;
    writeFileSync(pricesPath, JSON.stringify(prices, null, 2) + "\n");
  }
  writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n");
  console.log(`Apply-update: ${applied.length} price(s) applied, ${skipped.length} skipped, ${appstoreChanges.length} App Store cheapest change(s).`);
  for (const c of appstoreChanges) console.log(`  APPSTORE ${c.key}: ${c.old ? `${c.old.country} ${c.old.local}` : "(new)"} -> ${c.new.country} ${c.new.local} (~$${c.new.usd})`);
  for (const a of applied) console.log(`  APPLIED ${a.provider} ${a.plan}: ${a.old_us_price} -> ${a.new_us_price}`);
  for (const s of skipped) console.log(`  SKIPPED ${s.provider} ${s.label}: ${s.reason}`);
  if (!applied.length && summary.wrote_prices) console.log(`  No price change; stamped last_checked=${today}.`);
  if (!summary.wrote_prices) console.log("  No change to data/prices.json.");
  console.log(`Full report: ${outPath}`);
}

main();
