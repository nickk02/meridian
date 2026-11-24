import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../worker/ingest.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { runIngest } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

const quake = {
  type: "FeatureCollection",
  features: [{ id: "test-quake", geometry: { type: "Point", coordinates: [-122, 38, 5] },
    properties: { mag: 3.2, place: "Test quake", time: Date.now(), url: "https://earthquake.usgs.gov/test" } }],
};

function database({ checkpoint = Date.now(), failCorrelation = false, spatialRows = [] } = {}) {
  const writes = [];
  let lastLink = checkpoint;
  return {
    writes,
    prepare(sql) {
      return {
        sql, values: [],
        bind(...values) { return { ...this, values }; },
        async first() { return { m: sql.includes("FROM links") ? lastLink : checkpoint }; },
        async all() { return { results: sql === "SELECT id, type, lat, lon FROM objects" ? spatialRows : [] }; },
        async run() {
          if (failCorrelation && sql === "DELETE FROM cross_incidents") throw new Error("correlation failed");
          if (sql.startsWith("INSERT INTO ingest_state")) checkpoint = this.values[0];
          return { meta: { changes: 0 } };
        },
      };
    },
    async batch(statements) {
      writes.push(...statements);
      for (const s of statements) if (s.sql.startsWith("INSERT INTO links")) lastLink = s.values[7];
      return [];
    },
  };
}

test("archive fallback retains its original fetch timestamp", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("upstream unavailable"); };
  const db = database();
  const uploaded = new Date("2026-11-23T10:00:00Z");
  const raw = {
    async get(key) {
      return key === "raw/usgs/latest.json" ? { uploaded, async text() { return JSON.stringify(quake); } } : null;
    },
    async put() { throw new Error("failed upstream must not overwrite archive"); },
  };
  try {
    const result = await runIngest(db, undefined, raw);
    assert.equal(result.sources.find(s => s.source === "usgs")?.stale, true);
    const row = db.writes.find(s => s.sql.startsWith("INSERT INTO objects"));
    assert.ok(row, "archived event should still be ingested");
    assert.equal(row.values[9], uploaded.getTime(), "fetched_at must reflect the archived fetch");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an empty successful rebuild still gates the hourly sources", async () => {
  const originalFetch = globalThis.fetch;
  let heavyFetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("4.5_month")) heavyFetches++;
    throw new Error("upstream unavailable");
  };
  const db = database({ checkpoint: null });
  try {
    const first = await runIngest(db, undefined, undefined);
    assert.equal(first.links, 0);
    const second = await runIngest(db, undefined, undefined);
    assert.equal(second.links, -1, "a completed empty rebuild must not run again immediately");
    assert.equal(heavyFetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed correlation leaves the hourly rebuild eligible for retry", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("upstream unavailable"); };
  const db = database({ checkpoint: null, failCorrelation: true, spatialRows: [
    { id: "AIRPORT-test", type: "AIRPORT", lat: 38, lon: -122 },
    { id: "EQ-test", type: "SEISMIC", lat: 38.1, lon: -122.1 },
  ] });
  try {
    await assert.rejects(runIngest(db, undefined, undefined), /correlation failed/);
    await assert.rejects(runIngest(db, undefined, undefined), /correlation failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("successful fetch uses the current ingest timestamp", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("earthquake.usgs.gov")) return new Response(JSON.stringify(quake));
    throw new Error("unrelated source unavailable");
  };
  const db = database();
  try {
    const result = await runIngest(db, undefined, undefined);
    const row = db.writes.find(s => s.sql.startsWith("INSERT INTO objects"));
    assert.ok(row);
    assert.equal(row.values[9], result.ran);
    assert.equal(result.sources.find(s => s.source === "usgs")?.stale, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
