import { computeRisk, type CountryRisk } from "./risk";
import { listRiskInputs } from "./repo";

const WINDOW_MS = 8 * 86400000; // 7-day recency window plus the 24h comparison
const TTL_SECONDS = 300;

// Scores are shared by the API, the MCP tools and the briefs. A short KV cache
// keeps repeated reads from re-scanning D1.
export async function loadRisk(
  db: D1Database,
  cache: KVNamespace | undefined,
  now: number,
): Promise<CountryRisk[]> {
  const key = "risk:v2";
  if (cache) {
    try {
      const hit = await cache.get(key);
      if (hit) return JSON.parse(hit) as CountryRisk[];
    } catch {
      /* cache is optional */
    }
  }
  const risk = computeRisk(await listRiskInputs(db, now - WINDOW_MS), now);
  if (cache) {
    try {
      await cache.put(key, JSON.stringify(risk), { expirationTtl: TTL_SECONDS });
    } catch {
      /* best effort */
    }
  }
  return risk;
}
