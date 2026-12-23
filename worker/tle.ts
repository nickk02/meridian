// Satellite elements from CelesTrak. CelesTrak sometimes does not answer from
// Cloudflare for tens of seconds, so each request is timed out and the last
// complete copy is kept to serve in the meantime.

const FRESH_KEY = "tle:v1";
const LAST_GOOD_KEY = "tle:last-good";
const GROUPS = ["stations", "gps-ops", "visual"];
const TIMEOUT_MS = 8000;

async function fetchGroup(group: string): Promise<string> {
  try {
    const r = await fetch(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=tle`, {
      headers: { "user-agent": "meridian-cop" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return r.ok ? (await r.text()).replace(/\r/g, "").trim() : "";
  } catch {
    return "";
  }
}

// Returns "" only when CelesTrak gave nothing and no earlier copy exists.
export async function getTle(cache: KVNamespace | undefined): Promise<string> {
  const fresh = await cache?.get(FRESH_KEY);
  if (fresh) return fresh;

  const parts = await Promise.all(GROUPS.map(fetchGroup));
  const body = parts.filter(Boolean).join("\n");
  if (parts.every(Boolean)) {
    await cache?.put(FRESH_KEY, body, { expirationTtl: 3600 });
    await cache?.put(LAST_GOOD_KEY, body);
    return body;
  }
  return (await cache?.get(LAST_GOOD_KEY)) ?? body;
}
