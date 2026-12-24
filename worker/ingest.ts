// Ingestion: pull every adapter, upsert into the ontology preserving first_seen.
// Link derivation (Phase D) is invoked at the end once links exist.

import type { IngestObject } from "./adapters/types";
import type { Domain } from "../shared/types";
import { isValidCoord } from "../shared/coords";
import { usgsAdapter, usgsSigAdapter } from "./adapters/usgs";
import { eonetAdapter } from "./adapters/eonet";
import { gdacsAdapter } from "./adapters/gdacs";
import { nwsAdapter } from "./adapters/nws";
import { nhcAdapter } from "./adapters/nhc";
import { nifcAdapter } from "./adapters/nifc";
import { cneosAdapter } from "./adapters/cneos";
// adsb (aircraft) and digitraffic (vessels) are no longer ingested into D1:
// they are fast-moving and dominated the write budget, so they are served as
// live client overlays instead (see /api/aircraft and the global AIS overlay).
import { launchAdapter } from "./adapters/launch";
import { firmsAdapter } from "./adapters/firms";
import { capAlertHubAdapter } from "./adapters/capAlertHub";
import { whoAdapter } from "./adapters/who";
import { faaAdapter } from "./adapters/faa";
import { deriveLinks } from "./links";
import { resolveEntities } from "./entities";
import { countryAt } from "./geo/reverse";
import { correlate } from "./correlate";

const ADAPTERS = [
  usgsAdapter,
  eonetAdapter,
  gdacsAdapter,
  nwsAdapter,
  nhcAdapter,
  nifcAdapter,
  cneosAdapter,
  launchAdapter,
  firmsAdapter,
  usgsSigAdapter,
  capAlertHubAdapter,
  whoAdapter,
  faaAdapter,
];

// Feeds that only run on the gated (hourly) cycle, to bound their write cost.
// FIRMS is high-volume; the USGS 30-day significant feed is slow-changing; the
// CAP Alert Hub aggregator is three paginated GraphQL calls, so none of them
// need the 15-min cron.
const GATED_SOURCES = new Set(["firms", "usgs_sig", "cap_alerthub", "faa_nas"]);

// Every source maps to exactly one domain (Stage A). Objects inherit their
// adapter's domain, so a scope is just a domain filter.
const SOURCE_DOMAIN: Record<string, Domain> = {
  usgs: "seismic",
  eonet: "environmental",
  gdacs: "disaster",
  nws: "environmental",
  nhc: "environmental",
  nifc: "environmental",
  cneos: "space",
  airplanes: "aviation",
  digitraffic: "maritime",
  launchlibrary: "space",
  firms: "environmental",
  usgs_sig: "seismic",
  cap_alerthub: "environmental",
  who: "health",
  faa_nas: "transport",
};

// Static per-source reliability for the confidence score (Stage D).
const RELIABILITY: Record<string, number> = {
  usgs: 0.98, usgs_sig: 0.98, nws: 0.97, nhc: 0.97, nifc: 0.95, eonet: 0.95,
  gdacs: 0.95, cneos: 0.95, launchlibrary: 0.9, cap_alerthub: 0.9,
  airplanes: 0.85, digitraffic: 0.85, firms: 0.8, who: 0.92,
  faa_nas: 0.95,
};

// Fallback source endpoint when a feed item has no per-event URL.
const SOURCE_URL: Record<string, string> = {
  usgs: "https://earthquake.usgs.gov/earthquakes/",
  usgs_sig: "https://earthquake.usgs.gov/earthquakes/",
  eonet: "https://eonet.gsfc.nasa.gov/",
  gdacs: "https://www.gdacs.org/",
  nws: "https://www.weather.gov/",
  nhc: "https://www.nhc.noaa.gov/",
  nifc: "https://www.nifc.gov/",
  cneos: "https://cneos.jpl.nasa.gov/fireballs/",
  airplanes: "https://airplanes.live/",
  digitraffic: "https://www.digitraffic.fi/en/marine-traffic/",
  launchlibrary: "https://thespacedevs.com/llapi",
  firms: "https://firms.modaps.eosdis.nasa.gov/",
  cap_alerthub: "https://alerthub.ifrc.org/",
  who: "https://www.who.int/emergencies/disease-outbreak-news",
  faa_nas: "https://nasstatus.faa.gov/",
};

// confidence = reliability x recency. Recency decays linearly over a week to a
// floor; future-dated events (upcoming launches) read as fully current.
function confidenceFor(source: string, ts: number, now: number): number {
  const reliability = RELIABILITY[source] ?? 0.7;
  const ageDays = Math.max(0, (now - ts) / 86400000);
  const recency = Math.max(0.2, 1 - ageDays / 7);
  return Math.round(reliability * recency * 1000) / 1000;
}

// Only accept http(s) URLs, so a feed cannot inject a javascript: scheme that
// would execute when rendered as a link (anti-XSS).
function safeHttpUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const parsed = new URL(u);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function sourceUrlFor(o: IngestObject): string | null {
  const p = o.props ?? {};
  return (
    safeHttpUrl(p["url"]) ??
    safeHttpUrl(p["report"]) ??
    safeHttpUrl(p["advisory"]) ??
    safeHttpUrl(o.source_url) ??
    SOURCE_URL[o.source] ??
    null
  );
}

// Fast-moving sources whose stale positions are misleading: pruned aggressively
// so a landed aircraft or departed vessel drops off the map within the hour.
const FAST_SOURCES = ["airplanes", "digitraffic"];
const FAST_PRUNE_MS = 60 * 60 * 1000;

// FAA airport status is a live condition, not history: a closure or delay that
// has cleared must leave the map. The feed runs on the hourly gated cycle, so
// the window is 2.5 hours, which tolerates one missed run. The general prune
// skips AIRPORT objects (they include static anchors), so this one is explicit.
const STATUS_SOURCES = ["faa_nas"];
const STATUS_PRUNE_MS = 150 * 60 * 1000;

export interface IngestResult {
  ran: number;
  sources: { source: string; count: number; stale?: boolean }[];
  errors: { source: string; error: string }[];
  upserted: number;
  droppedCoords: number; // objects rejected at the door for bad/null coordinates
  pruned: number;
  links: number; // -1 when the link rebuild was skipped this cycle
  entities: number;
  entityLinks: number;
  incidents: number;
  correlatedLinks: number;
  crossIncidents: number;
}

// Object ingest runs every cron (15 min) for fresh dots, but link rebuild is
// expensive (full delete + reinsert), so it is gated to roughly hourly. Stale
// dynamic objects are pruned so the working set, and the rebuild cost, stay
// bounded inside D1's free tier.
const LINK_REBUILD_MS = 55 * 60 * 1000;
const PRUNE_AGE_MS = 12 * 60 * 60 * 1000;

const UPSERT = `INSERT INTO objects
  (id, type, name, lat, lon, severity, ts, source, source_url, fetched_at,
   confidence, domain, admin0, props, first_seen, last_seen)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, lat = excluded.lat, lon = excluded.lon,
    severity = excluded.severity, ts = excluded.ts, source = excluded.source,
    source_url = excluded.source_url, fetched_at = excluded.fetched_at,
    confidence = excluded.confidence, domain = excluded.domain,
    admin0 = excluded.admin0, props = excluded.props,
    last_seen = excluded.last_seen`;

async function upsertObjects(
  db: D1Database,
  items: IngestObject[],
  now: number,
  sourceFetchedAt: ReadonlyMap<string, number>,
): Promise<void> {
  const stmt = db.prepare(UPSERT);
  // Chunk so a single batch stays well within D1 statement limits.
  for (let i = 0; i < items.length; i += 50) {
    const chunk = items.slice(i, i + 50);
    await db.batch(
      chunk.map((o) =>
        stmt.bind(
          o.id,
          o.type,
          o.name,
          o.lat,
          o.lon,
          o.severity,
          o.ts,
          o.source,
          sourceUrlFor(o),
          sourceFetchedAt.get(o.source) ?? now,
          confidenceFor(o.source, o.ts, now),
          SOURCE_DOMAIN[o.source] ?? "other",
          o.admin0 ?? null,
          JSON.stringify(o.props),
          now,
        ),
      ),
    );
  }
}

// R2 key for a source's raw blob at a given time: raw/{source}/{yyyy}/{mm}/{dd}/{hhmm}.json
function rawKey(source: string, ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `raw/${source}/${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/` +
    `${p(d.getUTCDate())}/${p(d.getUTCHours())}${p(d.getUTCMinutes())}.json`
  );
}

export async function runIngest(
  db: D1Database,
  cache: KVNamespace | undefined,
  raw: R2Bucket | undefined,
  opts: { forceLinks?: boolean; keys?: Record<string, string | undefined> } = {},
): Promise<IngestResult> {
  const ran = Date.now();
  const collected: IngestObject[] = [];
  const sources: IngestResult["sources"] = [];
  const errors: IngestResult["errors"] = [];
  const sourceFetchedAt = new Map<string, number>();

  // The "heavy" cycle (forced, or the ~hourly link-rebuild interval) also drives
  // the gated high-volume feeds (FIRMS). On the 15-min cron between heavy cycles
  // those feeds are skipped to keep writes inside the free-tier budget.
  const lastHeavy = await db
    .prepare("SELECT completed_at AS m FROM ingest_state WHERE id = 'heavy'")
    .first<{ m: number | null }>();
  const heavyCycle = Boolean(opts.forceLinks) || !lastHeavy?.m || ran - lastHeavy.m >= LINK_REBUILD_MS;

  for (const adapter of ADAPTERS) {
    if (GATED_SOURCES.has(adapter.source) && !heavyCycle) continue;
    try {
      // Fetch upstream, archive the raw blob to R2 (timestamped + latest), then
      // normalize from the archived blob so refinement is decoupled from fetch.
      const upstream = await adapter.fetchRaw(cache, opts.keys);
      let payload: unknown = upstream;
      if (raw) {
        const body = JSON.stringify(upstream);
        await raw.put(rawKey(adapter.source, ran), body);
        await raw.put(`raw/${adapter.source}/latest.json`, body);
        const stored = await raw.get(`raw/${adapter.source}/latest.json`);
        if (stored) payload = JSON.parse(await stored.text());
      }
      const items = adapter.normalize(payload);
      collected.push(...items);
      sources.push({ source: adapter.source, count: items.length });
    } catch (e) {
      // Fail soft: if the upstream is down, re-normalize the last archived blob
      // so a transient outage does not drop the layer (the R2 tier's payoff).
      if (raw) {
        try {
          const stored = await raw.get(`raw/${adapter.source}/latest.json`);
          if (stored) {
            const items = adapter.normalize(JSON.parse(await stored.text()));
            sourceFetchedAt.set(adapter.source, stored.uploaded.getTime());
            collected.push(...items);
            sources.push({ source: adapter.source, count: items.length, stale: true });
            continue;
          }
        } catch {
          /* fall through to error */
        }
      }
      errors.push({ source: adapter.source, error: String(e) });
    }
  }

  // Reject bad/null coordinates at the door, before anything (admin0, upsert,
  // links, correlation, entities) can act on them. One validator, one place;
  // the rest of the system can assume every stored object is coordinate-clean.
  const clean = collected.filter((o) => isValidCoord(o.lat, o.lon));
  const droppedCoords = collected.length - clean.length;

  // Backfill admin0 from coordinates for land events the feed did not tag, so
  // every land event resolves to its country entity.
  for (const o of clean) {
    if (!o.admin0) {
      const iso3 = countryAt(o.lat, o.lon);
      if (iso3) o.admin0 = iso3;
    }
  }

  await upsertObjects(db, clean, ran, sourceFetchedAt);
  const ents = await resolveEntities(db, clean, ran);

  // Drop dynamic objects not refreshed recently; anchors are permanent.
  const prune = await db
    .prepare(
      `DELETE FROM objects
        WHERE type NOT IN ('PORT','CHOKEPOINT','AIRPORT')
          AND last_seen < ?1`,
    )
    .bind(ran - PRUNE_AGE_MS)
    .run();
  const fastPrune = await db
    .prepare(
      `DELETE FROM objects WHERE source IN (${FAST_SOURCES.map(() => "?").join(",")})
        AND last_seen < ?`,
    )
    .bind(...FAST_SOURCES, ran - FAST_PRUNE_MS)
    .run();
  const statusPrune = await db
    .prepare(
      `DELETE FROM objects WHERE source IN (${STATUS_SOURCES.map(() => "?").join(",")})
        AND last_seen < ?`,
    )
    .bind(...STATUS_SOURCES, ran - STATUS_PRUNE_MS)
    .run();
  const pruned =
    (prune.meta.changes ?? 0) + (fastPrune.meta.changes ?? 0) + (statusPrune.meta.changes ?? 0);

  // Rebuild links + incidents only when due (or forced by a manual run).
  let links = -1;
  let incidents = 0;
  let correlatedLinks = 0;
  let crossIncidents = 0;
  if (heavyCycle) {
    links = await deriveLinks(db);
    const corr = await correlate(db, ran);
    incidents = corr.incidents;
    correlatedLinks = corr.correlatedLinks;
    crossIncidents = corr.crossIncidents;
    // A link write does not prove correlation finished. Record completion only
    // after both rebuilds succeed, including successful empty rebuilds.
    await db.prepare(
      "INSERT INTO ingest_state (id, completed_at) VALUES ('heavy', ?1) " +
      "ON CONFLICT(id) DO UPDATE SET completed_at = excluded.completed_at",
    ).bind(Date.now()).run();
  }

  return {
    ran,
    sources,
    errors,
    upserted: clean.length,
    droppedCoords,
    pruned,
    links,
    entities: ents.entities,
    entityLinks: ents.links,
    incidents,
    correlatedLinks,
    crossIncidents,
  };
}
