// Grounded country briefs. The model only sees the events behind a country's
// risk score, each tagged [E1], [E2]...; every sentence it returns must cite
// at least one tag. Sentences without a valid tag are dropped, and if nothing
// survives, no brief is returned. Briefs are cached in KV, so the free-tier AI
// allowance is spent at most once per country per window.

import type { CountryRisk } from "./risk";

const MODEL = "@cf/mistralai/mistral-small-3.1-24b-instruct";
const TTL_SECONDS = 6 * 3600;

export interface Brief {
  iso3: string;
  text: string;
  citations: { ref: string; id: string; name: string; source: string | null }[];
  model: string;
  generated_at: number;
}

export function buildPrompt(risk: CountryRisk): { system: string; user: string } {
  const lines = risk.top.map(
    (t, i) => `[E${i + 1}] ${t.name} (${t.domain}, severity ${t.severity}/4, source ${t.source ?? "unknown"})`,
  );
  return {
    system:
      "You write short factual briefs for an event monitor. Use only the listed events. " +
      "Write 2 to 4 plain sentences. End every sentence with the tags of the events it " +
      "relies on, like [E1] or [E2][E3]. Do not state causes, predictions or anything not " +
      "in the list. Do not mention scores.",
    user: `Country ${risk.iso3}, ${risk.event_count} recent events, risk band ${risk.band}.\n${lines.join("\n")}`,
  };
}

// Keep only sentences that cite at least one real tag, and drop unknown tags.
export function groundText(raw: string, risk: CountryRisk): { text: string; used: number[] } {
  const max = risk.top.length;
  const kept: string[] = [];
  const used = new Set<number>();
  const sentences = raw.replace(/\s+/g, " ").trim().match(/[^.!?]+[.!?]?(?:\s*\[E\d+\])*/g) ?? [];
  for (const s of sentences) {
    const tags = [...s.matchAll(/\[E(\d+)\]/g)].map((m) => Number(m[1]));
    const valid = tags.filter((n) => n >= 1 && n <= max);
    if (valid.length === 0 || valid.length !== tags.length) continue;
    valid.forEach((n) => used.add(n));
    kept.push(s.trim());
  }
  return { text: kept.join(" "), used: [...used].sort((a, b) => a - b) };
}

export async function getBrief(
  ai: Ai,
  cache: KVNamespace | undefined,
  risk: CountryRisk,
  now: number,
): Promise<Brief | null> {
  const key = `brief:v1:${risk.iso3}:${Math.floor(now / (TTL_SECONDS * 1000))}`;
  if (cache) {
    try {
      const hit = await cache.get(key);
      if (hit) return JSON.parse(hit) as Brief;
    } catch {
      /* cache is optional */
    }
  }
  if (risk.top.length === 0) return null;
  const { system, user } = buildPrompt(risk);
  const out = (await ai.run(MODEL as keyof AiModels, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    max_tokens: 220,
    temperature: 0.2,
  } as never)) as { response?: string };
  const { text, used } = groundText(out?.response ?? "", risk);
  if (!text) return null;
  const brief: Brief = {
    iso3: risk.iso3,
    text,
    citations: used.map((n) => {
      const t = risk.top[n - 1];
      return { ref: `E${n}`, id: t.id, name: t.name, source: t.source };
    }),
    model: MODEL,
    generated_at: now,
  };
  if (cache) {
    try {
      await cache.put(key, JSON.stringify(brief), { expirationTtl: TTL_SECONDS });
    } catch {
      /* best effort */
    }
  }
  return brief;
}
