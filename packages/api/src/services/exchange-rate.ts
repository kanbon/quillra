/**
 * USD to EUR conversion for billing. AI usage is recorded in US dollars, the
 * invoices are in euros.
 *
 * The rate is the European Central Bank's daily euro reference rate. The feed
 * quotes how many dollars one euro buys, so the conversion divides by it.
 */
const ECB_DAILY_RATES_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

export function parseEcbUsdPerEur(xml: string): number | null {
  const match = /currency=['"]USD['"]\s+rate=['"]([0-9.]+)['"]/.exec(xml);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** How many euros one US dollar is worth, straight from the ECB feed. */
export async function fetchEcbUsdToEurRate(fetchImpl: typeof fetch = fetch): Promise<number> {
  const response = await fetchImpl(ECB_DAILY_RATES_URL, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    throw new Error(`The ECB exchange rate feed answered with HTTP ${response.status}.`);
  }
  const usdPerEur = parseEcbUsdPerEur(await response.text());
  if (usdPerEur === null) {
    throw new Error("The ECB exchange rate feed did not contain a USD rate.");
  }
  return 1 / usdPerEur;
}

// The ECB publishes one rate per working day, so a few hours of caching loses
// nothing and keeps page loads that show an estimate from calling the feed.
const RATE_CACHE_MS = 6 * 60 * 60_000;
let cachedRate: { value: number; fetchedAt: number } | null = null;

/** The ECB reference rate, fetched at most once every few hours. */
export async function getUsdToEurRate(now: number = Date.now()): Promise<number> {
  if (cachedRate && now - cachedRate.fetchedAt < RATE_CACHE_MS) return cachedRate.value;
  const value = await fetchEcbUsdToEurRate();
  cachedRate = { value, fetchedAt: now };
  return value;
}
