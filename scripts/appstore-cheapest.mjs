// App Store cheapest-region feed for the AI Plan Price Monitor.
//
// Source: appstoreprice.org's sanctioned machine-readable per-app
// summaries (https://appstoreprice.org/en/apps/{appStoreId}/data.md),
// which the site publishes for exactly this kind of per-app lookup
// (see its llms.txt: fetch per app, rate-limited, no bulk catalog
// download). Four requests per run, one per tracked app. The full
// per-country table lives behind the site's signed API; we do NOT
// scrape around that — this feed only carries the cheapest region
// per plan, which is what the summary publishes.
//
// These are Apple App Store in-app prices, NOT web prices. They are
// stored in their own prices.json section (appstore_cheapest) and
// labelled as such on the site; they never overwrite web prices or
// the hand-maintained country tables.
//
// Fail-soft by design: a failed fetch or parse for one app records an
// error and omits that app's plans; apply-update.mjs then keeps the
// previous values. Nothing here writes data/prices.json.
//
// Standalone: node scripts/appstore-cheapest.mjs  (prints JSON)

const TIMEOUT_MS = 20000;
const UA = "AI-Plan-Price-Monitor/1.0 (daily price check; +https://stc-us.github.io/ai-plan-monitor/)";

// Product-name patterns -> monitor plan keys. Names come from the
// data.md "Lowest price by product" table; patterns are tolerant of
// storage suffixes (Gemini) but anchored so credit packs (period "-")
// and unrelated tiers never map.
const APPS = [
  {
    app: "chatgpt",
    id: "6448311069",
    rules: [
      { re: /^ChatGPT Go$/, period: "P1M", key: "chatgpt_go_monthly" },
      { re: /^ChatGPT Plus$/, period: "P1M", key: "chatgpt_plus_monthly" },
      { re: /^ChatGPT Plus$/, period: "P1Y", key: "chatgpt_plus_yearly" },
      { re: /^ChatGPT Pro 100$/, period: "P1M", key: "chatgpt_pro100_monthly" },
      { re: /^ChatGPT Pro 200$/, period: "P1M", key: "chatgpt_pro200_monthly" },
      { re: /^ChatGPT Pro 500$/, period: "P1M", key: "chatgpt_pro500_monthly" },
    ],
  },
  {
    app: "claude",
    id: "6473753684",
    rules: [
      { re: /^Claude Pro( - (Monthly|Annual))?$/, period: "P1M", key: "claude_pro_monthly" },
      { re: /^Claude Pro( - (Monthly|Annual))?$/, period: "P1Y", key: "claude_pro_yearly" },
      { re: /^Claude Max\b/, period: "P1M", key: "claude_max_monthly" },
      { re: /^Claude Ultra\b/, period: "P1M", key: "claude_ultra_monthly" },
    ],
  },
  {
    app: "gemini",
    id: "6477489729",
    rules: [
      { re: /^Google AI Plus \(400 GB\)$/, period: "P1M", key: "google_ai_plus_monthly" },
      { re: /^Google AI Plus \(400 GB\)$/, period: "P1Y", key: "google_ai_plus_yearly" },
      { re: /^Google AI Pro \(5 TB\)$/, period: "P1M", key: "google_ai_pro_monthly" },
      { re: /^Google AI Pro \(5 TB\)$/, period: "P1Y", key: "google_ai_pro_yearly" },
      { re: /^Google AI Ultra \(30 TB\)$/, period: "P1M", key: "google_ai_ultra_monthly" },
      { re: /^Google AI Ultra \(30 TB\)$/, period: "P1Y", key: "google_ai_ultra_yearly" },
    ],
  },
  {
    app: "perplexity",
    id: "1668000334",
    rules: [
      { re: /^Perplexity Pro$/, period: "P1M", key: "perplexity_pro_monthly" },
      { re: /^Perplexity Pro$/, period: "P1Y", key: "perplexity_pro_yearly" },
      { re: /^Perplexity Max\b/, period: "P1M", key: "perplexity_max_monthly" },
    ],
  },
];

async function fetchText(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/markdown,text/plain" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// Parse the "Lowest price by product" markdown table.
// Row: | Product | Period | Lowest region | Original price | USD reference | Price unchanged since | Source | Regions |
export function parseDataMd(md) {
  const rows = [];
  for (const line of md.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|") || !t.endsWith("|")) continue;
    const cells = t.slice(1, -1).split("|").map(c => c.trim());
    if (cells.length !== 8) continue;
    const [product, period, region, local, usd, unchangedSince, , regions] = cells;
    if (product === "Product" || /^-+$/.test(product)) continue;
    const regionMatch = region.match(/^(.*?)\s*\(([A-Z]{2})\)$/);
    const usdNum = Number(usd);
    const regionsNum = Number(regions);
    if (!regionMatch || !Number.isFinite(usdNum) || !Number.isFinite(regionsNum)) continue;
    rows.push({
      product,
      period,
      country: regionMatch[1],
      country_code: regionMatch[2],
      local,
      usd: usdNum,
      price_unchanged_since: /^\d{4}-\d{2}-\d{2}$/.test(unchangedSince) ? unchangedSince : null,
      regions: regionsNum,
    });
  }
  return rows;
}

export async function fetchAppStoreCheapest() {
  const checkedAt = new Date().toISOString();
  const plans = {};
  const errors = [];
  const unmapped = [];
  for (const { app, id, rules } of APPS) {
    const url = `https://appstoreprice.org/en/apps/${id}/data.md`;
    let page;
    try {
      page = await fetchText(url);
    } catch (e) {
      errors.push({ app, url, error: e.name === "AbortError" ? "timeout after 20s" : e.message });
      continue;
    }
    if (!page.ok) {
      errors.push({ app, url, error: `HTTP ${page.status}` });
      continue;
    }
    const rows = parseDataMd(page.body);
    if (rows.length === 0) {
      errors.push({ app, url, error: "no price rows parsed (format changed?)" });
      continue;
    }
    for (const row of rows) {
      if (row.period !== "P1M" && row.period !== "P1Y") continue; // credit packs etc.
      const rule = rules.find(r => r.period === row.period && r.re.test(row.product));
      if (!rule) {
        if (!unmapped.some(u => u.app === app && u.product === row.product && u.period === row.period)) {
          unmapped.push({ app, product: row.product, period: row.period });
        }
        continue;
      }
      // One product can appear as several rows (distinct IAP SKUs priced
      // in different region subsets, incl. legacy/promo SKUs that can
      // look cheaper). The site's own headline cheapest follows the
      // canonical SKU: the widest-coverage row, first such row wins.
      // (Verified 2026-12-15 against the Gemini and Perplexity
      // headlines, where a narrower SKU row undercut the canonical one.)
      const prev = plans[rule.key];
      if (!prev || row.regions > prev.regions) {
        plans[rule.key] = {
          plan: row.product,
          period: row.period,
          country: row.country,
          country_code: row.country_code,
          local: row.local,
          usd: row.usd,
          regions: row.regions,
          price_unchanged_since: row.price_unchanged_since,
          source_url: `https://appstoreprice.org/en/apps/${id}`,
        };
      }
    }
  }
  return {
    checked_at: checkedAt,
    source: "appstoreprice.org",
    source_note:
      "Apple App Store in-app prices, cheapest region per plan, via appstoreprice.org daily summaries. Not web prices; buying needs an Apple ID and payment method from that region.",
    plans,
    errors,
    unmapped,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fetchAppStoreCheapest()
    .then(r => console.log(JSON.stringify(r, null, 2)))
    .catch(e => {
      console.error("appstore-cheapest failed:", e.message);
      process.exitCode = 1;
    });
}
