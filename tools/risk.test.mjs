import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

async function load(entry) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true, platform: "node", format: "esm", write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
}
const { computeRisk, bandFor } = await load("../worker/risk.ts");
const { groundText } = await load("../worker/brief.ts");
const { handleRpc, TOOLS } = await load("../worker/mcp.ts");

const NOW = Date.UTC(2026, 11, 9, 12);
const ev = (o) => ({ id: "e", name: "n", type: "SEISMIC", domain: "seismic", severity: 3, ts: NOW - 3600e3,
  admin0: "JPN", source: "usgs", confidence: 0.9, ...o });

test("risk ignores static anchors and events without a country", () => {
  const r = computeRisk([ev({ id: "a", type: "AIRPORT" }), ev({ id: "b", admin0: null })], NOW);
  assert.deepEqual(r, []);
});

test("more and stronger events raise the score, and top lists the largest contributor", () => {
  const one = computeRisk([ev({ id: "a" })], NOW)[0];
  const many = computeRisk([ev({ id: "a" }), ev({ id: "b", severity: 4 }), ev({ id: "c", domain: "disaster", type: "FLOOD" })], NOW)[0];
  assert.ok(many.score > one.score);
  assert.equal(many.event_count, 3);
  assert.equal(many.top[0].id, "b");
});

test("old events decay and 24h change reflects new arrivals", () => {
  const fresh = ev({ id: "new", ts: NOW - 3600e3 });
  const r = computeRisk([fresh], NOW)[0];
  assert.ok(r.change24h > 0, "an event that arrived in the last day raises the score");
  const old = computeRisk([ev({ id: "old", ts: NOW - 6 * 86400e3 })], NOW)[0];
  assert.ok(old.score < r.score);
});

test("bands follow score thresholds", () => {
  assert.equal(bandFor(5), "low");
  assert.equal(bandFor(30), "elevated");
  assert.equal(bandFor(80), "severe");
});

test("brief grounding drops uncited and invalidly cited sentences", () => {
  const risk = { iso3: "JPN", top: [{ id: "a" }, { id: "b" }] };
  const g = groundText("A quake struck. [E1] Experts predict more. A flood hit [E2]. Made up [E9].", risk);
  assert.equal(g.text, "A quake struck. [E1] A flood hit [E2].");
  assert.deepEqual(g.used, [1, 2]);
});

test("MCP lists tools, answers pings, ignores notifications and reports tool errors", async () => {
  const ctx = {};
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, ctx), null);
  const list = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ctx);
  assert.equal(list.result.tools.length, TOOLS.length);
  const bad = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_country_risk", arguments: { iso3: "x" } } }, ctx);
  assert.equal(bad.result.isError, true);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 3, method: "nope" }, ctx)).error.code, -32601);
});
