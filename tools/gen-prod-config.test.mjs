import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = new URL("./gen-prod-config.mjs", import.meta.url);
const template = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");

function run({ ids, env = {}, config = template } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "meridian-config-"));
  try {
    writeFileSync(join(cwd, "wrangler.jsonc"), config);
    if (ids) writeFileSync(join(cwd, ".prod-ids.json"), JSON.stringify(ids));
    const result = spawnSync(process.execPath, [fileURLToPath(script)], {
      cwd, encoding: "utf8", env: { ...process.env, D1_ID: "", KV_ID: "", ...env },
    });
    let output;
    try { output = readFileSync(join(cwd, "wrangler.prod.local.jsonc"), "utf8"); } catch {}
    return { ...result, output };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("generates both bindings from local ids", () => {
  const result = run({ ids: { d1: "local-db", kv: "local-kv" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /"database_id": "local-db"/);
  assert.match(result.output, /"id": "local-kv"/);
});

test("CI environment ids take precedence over local ids", () => {
  const result = run({ ids: { d1: "local-db", kv: "local-kv" }, env: { D1_ID: "ci-db", KV_ID: "ci-kv" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /"database_id": "ci-db"/);
  assert.match(result.output, /"id": "ci-kv"/);
});

test("missing ids produce an actionable error", () => {
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Set D1_ID and KV_ID, or create .prod-ids.json/);
  assert.equal(result.output, undefined);
});

test("a partial environment override retains its value", () => {
  const result = run({ ids: { d1: "local-db", kv: "local-kv" }, env: { D1_ID: "ci-db" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /"database_id": "ci-db"/);
  assert.match(result.output, /"id": "local-kv"/);
});

test("a changed KV layout fails before writing an incomplete config", () => {
  const result = run({ ids: { d1: "local-db", kv: "local-kv" }, config: template.replace('{ "binding": "CACHE" }', '{"binding":"CACHE"}') });
  assert.notEqual(result.status, 0);
  assert.equal(result.output, undefined);
});
