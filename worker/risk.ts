// Country risk index. Computed at read time from events already in D1, so it
// adds no writes. Each score is a sum of per-event contributions, and the
// response lists the top contributors with their source, so the number can
// always be traced back to the events behind it. It measures how much
// hazardous activity Meridian currently sees in a country. It is not a
// forecast, and a country with no feed coverage scores 0, not "safe".

import type { Domain } from "../shared/types";

export interface RiskInput {
  id: string;
  name: string;
  type: string;
  domain: Domain;
  severity: number;
  ts: number;
  admin0: string | null;
  source: string | null;
  confidence: number;
}

export interface RiskContributor {
  id: string;
  name: string;
  domain: Domain;
  source: string | null;
  severity: number;
  points: number;
}

export interface CountryRisk {
  iso3: string;
  score: number; // 0-100
  band: "low" | "guarded" | "elevated" | "high" | "severe";
  change24h: number; // score now minus score 24 hours ago, same events
  event_count: number;
  by_domain: Partial<Record<Domain, number>>;
  top: RiskContributor[];
}

// How much a domain counts toward instability. Conflict would weigh most once
// a feed exists. Space and static anchors carry almost no country risk.
export const DOMAIN_WEIGHT: Record<Domain, number> = {
  conflict: 1.0,
  political: 0.7,
  disaster: 0.8,
  health: 0.6,
  seismic: 0.6,
  environmental: 0.5,
  energy: 0.5,
  civic: 0.4,
  transport: 0.3,
  maritime: 0.2,
  aviation: 0.1,
  space: 0.05,
  other: 0.2,
};

const STATIC_TYPES = new Set(["PORT", "CHOKEPOINT", "AIRPORT"]);
const MAX_SEVERITY = 4;
const WEEK_MS = 7 * 86400000;
// A country scoring this many raw points reads as 100. Saturating keeps one
// huge event from pinning the scale and lets many small ones add up.
const SATURATION = 12;
// One domain cannot fill the scale alone. Without this a country that a dense
// feed covers (NWS alerts for the US, hundreds of minor quakes) would outscore
// one with a few serious events across several domains.
const DOMAIN_CAP = 6;

function recency(ts: number, at: number): number {
  const age = Math.max(0, at - ts);
  return Math.max(0.2, 1 - age / WEEK_MS);
}

function pointsFor(e: RiskInput, at: number): number {
  if (e.ts > at) return 0; // not yet happened at the time being scored
  if (STATIC_TYPES.has(e.type)) return 0;
  const sev = Math.min(Math.max(e.severity, 0), MAX_SEVERITY) / MAX_SEVERITY;
  const w = DOMAIN_WEIGHT[e.domain] ?? DOMAIN_WEIGHT.other;
  return sev * w * Math.max(0.1, Math.min(1, e.confidence)) * recency(e.ts, at);
}

function toScore(raw: number): number {
  return Math.round(100 * (1 - Math.exp(-raw / SATURATION)));
}

export function bandFor(score: number): CountryRisk["band"] {
  if (score >= 75) return "severe";
  if (score >= 50) return "high";
  if (score >= 30) return "elevated";
  if (score >= 10) return "guarded";
  return "low";
}

export function computeRisk(events: RiskInput[], now: number): CountryRisk[] {
  const byCountry = new Map<string, RiskInput[]>();
  for (const e of events) {
    if (!e.admin0 || STATIC_TYPES.has(e.type)) continue;
    const list = byCountry.get(e.admin0);
    if (list) list.push(e);
    else byCountry.set(e.admin0, [e]);
  }
  const dayAgo = now - 86400000;
  const out: CountryRisk[] = [];
  for (const [iso3, list] of byCountry) {
    let rawPrev = 0;
    const rawNow: Partial<Record<Domain, number>> = {};
    const rawThen: Partial<Record<Domain, number>> = {};
    const by: Partial<Record<Domain, number>> = {};
    const contrib: RiskContributor[] = [];
    for (const e of list) {
      const p = pointsFor(e, now);
      rawThen[e.domain] = (rawThen[e.domain] ?? 0) + pointsFor(e, dayAgo);
      if (p <= 0) continue;
      rawNow[e.domain] = (rawNow[e.domain] ?? 0) + p;
      by[e.domain] = Math.round(((by[e.domain] ?? 0) + p) * 100) / 100;
      contrib.push({
        id: e.id,
        name: e.name,
        domain: e.domain,
        source: e.source,
        severity: e.severity,
        points: Math.round(p * 100) / 100,
      });
    }
    if (contrib.length === 0) continue;
    contrib.sort((a, b) => b.points - a.points || a.id.localeCompare(b.id));
    const capped = (m: Partial<Record<Domain, number>>) =>
      Object.values(m).reduce((a, v) => a + Math.min(v ?? 0, DOMAIN_CAP), 0);
    const raw = capped(rawNow);
    rawPrev = capped(rawThen);
    const score = toScore(raw);
    out.push({
      iso3,
      score,
      band: bandFor(score),
      change24h: score - toScore(rawPrev),
      event_count: contrib.length,
      by_domain: by,
      top: contrib.slice(0, 5),
    });
  }
  out.sort((a, b) => b.score - a.score || a.iso3.localeCompare(b.iso3));
  return out;
}
