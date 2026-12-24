import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../worker/cache.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { cachedFetchJson } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

async function withFetch(handler, check) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { await check(); } finally { globalThis.fetch = original; }
}

test("cache read failures do not prevent an upstream fetch", async () => {
  const cache = { async get() { throw new Error("KV unavailable"); }, async put() {} };
  await withFetch(async () => Response.json({ current: true }), async () => {
    assert.deepEqual(await cachedFetchJson(cache, "feed", "https://example.test/feed", 60), { current: true });
  });
});

test("corrupt cached JSON is replaced with a valid upstream response", async () => {
  let written;
  const cache = { async get() { return "<html>error</html>"; }, async put(_key, value) { written = value; } };
  await withFetch(async () => Response.json({ current: true }), async () => {
    assert.deepEqual(await cachedFetchJson(cache, "feed", "https://example.test/feed", 60), { current: true });
    assert.deepEqual(JSON.parse(written), { current: true });
  });
});

test("invalid upstream JSON never enters the cache", async () => {
  let writes = 0;
  const cache = { async get() { return null; }, async put() { writes++; } };
  await withFetch(async () => new Response("not json"), async () => {
    await assert.rejects(cachedFetchJson(cache, "feed", "https://example.test/feed", 60), SyntaxError);
    assert.equal(writes, 0);
  });
});

test("valid cache hits do not contact the upstream", async () => {
  const cache = { async get() { return '{"cached":true}'; } };
  await withFetch(async () => { throw new Error("must not fetch"); }, async () => {
    assert.deepEqual(await cachedFetchJson(cache, "feed", "https://example.test/feed", 60), { cached: true });
  });
});

test("Headers instances retain caller headers and user agent", async () => {
  await withFetch(async (_url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("user-agent"), "custom-agent");
    return Response.json({ ok: true });
  }, async () => {
    await cachedFetchJson(undefined, "feed", "https://example.test/feed", 60, {
      headers: new Headers({ "content-type": "application/json", "user-agent": "custom-agent" }),
    });
  });
});
