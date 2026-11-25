// FAA National Airspace System status: active airport closures, ground stops,
// ground delay programs and arrival/departure delays (keyless public XML).
// The feed names airports by IATA-style code and carries no coordinates, so
// positions come from a static table of US scheduled-service airports built
// from OurAirports (public domain). An airport missing from the table is
// dropped, never guessed.

import type { IngestObject } from "./types";
import airports from "../geo/us-airports.json";

const URL = "https://nasstatus.faa.gov/api/airport-status-information";
const PAGE = "https://nasstatus.faa.gov/";

const AIRPORTS = airports as unknown as Record<string, [string, number, number]>;

export interface FaaRaw {
  xml: string;
  fetched_at: number;
}

type Kind = "closure" | "ground_stop" | "ground_delay" | "delay";

const SEVERITY: Record<Kind, number> = {
  closure: 3,
  ground_stop: 3,
  ground_delay: 2,
  delay: 2,
};

const LABEL: Record<Kind, string> = {
  closure: "Airport closure",
  ground_stop: "Ground stop",
  ground_delay: "Ground delay program",
  delay: "Delays",
};

function kindOf(blockName: string): Kind | null {
  const n = blockName.toLowerCase();
  if (n.includes("closure")) return "closure";
  if (n.includes("ground stop")) return "ground_stop";
  if (n.includes("ground delay")) return "ground_delay";
  if (n.includes("delay")) return "delay";
  return null;
}

function decode(s: string): string {
  return s
    .replace(/&#xd;|&#13;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return m ? decode(m[1]) : null;
}

// Parse "Wed Nov 25 07:53:50 2026 GMT" (the feed's own snapshot time).
function parseUpdateTime(s: string | null): number | null {
  if (!s) return null;
  const t = Date.parse(s.replace(/^[A-Za-z]{3}\s+/, ""));
  return Number.isFinite(t) ? t : null;
}

export function normalizeFaa(raw: FaaRaw): IngestObject[] {
  const xml = raw.xml;
  const ts = parseUpdateTime(tag(xml, "Update_Time")) ?? raw.fetched_at;
  const out = new Map<string, IngestObject>();

  const blocks = xml.match(/<Delay_type>[\s\S]*?<\/Delay_type>/g) ?? [];
  for (const block of blocks) {
    const kind = kindOf(tag(block, "Name") ?? "");
    if (!kind) continue;
    // Every entry that names an airport, whatever the wrapper element is.
    // ARPT is the first child of each entry, so an entry runs from its ARPT
    // to the next one (or the end of the block).
    const starts = [...block.matchAll(/<ARPT>/g)].map((m) => m.index ?? 0);
    const entries = starts.map((s, i) => block.slice(s, starts[i + 1] ?? block.length));
    for (const entry of entries) {
      const code = (tag(entry, "ARPT") ?? "").toUpperCase();
      const known = AIRPORTS[code];
      if (!known) continue;
      const reason = tag(entry, "Reason");
      // "CLSD TO NON SKED ..." closes the field to general aviation only.
      // Scheduled service continues, so it is not an airport closure.
      if (kind === "closure" && /NON\s*SKED/i.test(reason ?? "")) continue;
      const id = `FAA-${code}-${kind}`;
      if (out.has(id)) continue;
      const [name, lat, lon] = known;
      out.set(id, {
        id,
        type: "AIRPORT",
        name: `${code} ${LABEL[kind].toLowerCase()}`,
        lat,
        lon,
        severity: SEVERITY[kind],
        ts,
        source: "faa_nas",
        admin0: "USA",
        source_url: PAGE,
        props: {
          iata: code,
          airport: name,
          kind,
          reason,
          start: tag(entry, "Start"),
          reopen: tag(entry, "Reopen"),
          end_time: tag(entry, "End_Time"),
          avg: tag(entry, "Avg"),
          max: tag(entry, "Max"),
          trend: tag(entry, "Trend"),
          direction: /<Arrival_Departure\s+Type="([^"]+)"/.exec(entry)?.[1] ?? null,
        },
      });
    }
  }
  return [...out.values()];
}

export const faaAdapter = {
  source: "faa_nas",
  async fetchRaw(): Promise<FaaRaw> {
    const res = await fetch(URL, {
      headers: { "user-agent": "meridian/0.1 (open-data ingest)" },
    });
    if (!res.ok) throw new Error(`feed ${URL} returned ${res.status}`);
    return { xml: await res.text(), fetched_at: Date.now() };
  },
  normalize(raw: unknown): IngestObject[] {
    return normalizeFaa(raw as FaaRaw);
  },
};
