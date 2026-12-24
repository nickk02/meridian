import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../worker/index.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
  plugins: [{ name: "local-worker-base", setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "test" }));
    build.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: "export class DurableObject {}" }));
  } }],
});
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const request = (path, env = {}, init) => worker.fetch(new Request(`https://meridian.test${path}`, init), env);

test("liveness and missing database responses are distinct", async () => {
  assert.equal((await request("/api/health")).status, 200);
  const response = await request("/api/types");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "database not bound" });
});

test("positive fractional limits return at least one result", async () => {
  let bound;
  const DB = { prepare() { return { bind(...values) { bound = values; return this; }, async all() { return { results: [] }; } }; } };
  assert.equal((await request("/api/objects?limit=0.5", { DB })).status, 200);
  assert.deepEqual(bound, [1]);
});

test("invalid limits use the default and large limits are capped", async () => {
  let bound;
  const DB = { prepare() { return { bind(...values) { bound = values; return this; }, async all() { return { results: [] }; } }; } };
  for (const limit of ["", "bad", "0", "-1"]) {
    await request(`/api/objects?limit=${limit}`, { DB });
    assert.deepEqual(bound, [2000]);
  }
  await request("/api/objects?limit=999999", { DB });
  assert.deepEqual(bound, [5000]);
});

test("AIS proxy preserves collector failure status", async () => {
  const AIS = { idFromName() { return "global"; }, get() { return { async fetch() { return Response.json({ error: "collector unavailable" }, { status: 503 }); } }; } };
  const response = await request("/api/ais", { AIS });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "collector unavailable" });
});

test("AIS administrative controls require authorization", async () => {
  const AIS = { idFromName() { throw new Error("must not access collector"); } };
  for (const query of ["run", "debug"]) {
    assert.equal((await request(`/api/ais?${query}=1`, { AIS, INGEST_TOKEN: "test-only" })).status, 401);
  }
});

test("satellite data survives cache write failures", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("satellite orbital data");
  const CACHE = { async get() { return null; }, async put() { throw new Error("KV unavailable"); } };
  try {
    const response = await request("/api/tle", { CACHE });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /satellite orbital data/);
  } finally { globalThis.fetch = originalFetch; }
});

test("satellite data survives cache read failures", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("satellite orbital data");
  const CACHE = { async get() { throw new Error("KV unavailable"); }, async put() {} };
  try {
    const response = await request("/api/tle", { CACHE });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /satellite orbital data/);
  } finally { globalThis.fetch = originalFetch; }
});

test("unknown API routes return JSON rather than the SPA", async () => {
  const response = await request("/api/unknown");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "not found" });
});

test("malformed actions fail before database queries", async () => {
  const DB = { prepare() { throw new Error("must not query database"); } };
  for (const body of ["invalid json", JSON.stringify({ object_id: "x", action: "DELETE" })]) {
    const response = await request("/api/action", { DB, INGEST_TOKEN: "test-only" }, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-only" }, body,
    });
    assert.equal(response.status, 400);
  }
});
