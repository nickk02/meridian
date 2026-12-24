import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../worker/adapters/launch.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { normalizeLaunches } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const launch = { id: "test", name: "Test launch", net: "2026-11-25T12:00:00Z", pad: { latitude: "28.5", longitude: "-80.6" } };

test("valid launch coordinates and schedule are retained", () => {
  const [item] = normalizeLaunches({ results: [launch] });
  assert.equal(item.lat, 28.5);
  assert.equal(item.lon, -80.6);
  assert.equal(item.ts, Date.parse(launch.net));
});

test("missing or blank pad coordinates do not become zero", () => {
  for (const field of ["latitude", "longitude"]) {
    for (const value of [null, undefined, "", " "]) {
      assert.deepEqual(normalizeLaunches({ results: [{ ...launch, pad: { ...launch.pad, [field]: value } }] }), []);
    }
  }
});

test("invalid dates do not become fabricated epoch events", () => {
  for (const net of ["", "not a date"]) assert.deepEqual(normalizeLaunches({ results: [{ ...launch, net }] }), []);
});

test("a real zero longitude remains valid", () => {
  const [item] = normalizeLaunches({ results: [{ ...launch, pad: { latitude: 10, longitude: 0 } }] });
  assert.equal(item.lon, 0);
});
