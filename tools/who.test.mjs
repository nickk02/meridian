import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../worker/adapters/who.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { normalizeWho } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

function report(overrides = {}) {
  return {
    Id: "test-report", Title: "Influenza A(H5N1) - United States of America",
    PublicationDate: "2026-11-24T10:52:39Z", ItemDefaultUrl: "/2026-DON629", ...overrides,
  };
}

test("WHO source links resolve to the article, not the site root", () => {
  const [event] = normalizeWho({ value: [report()] });
  assert.equal(event.props.url, "https://www.who.int/emergencies/disease-outbreak-news/item/2026-DON629");
});

test("an absolute WHO article URL remains intact", () => {
  const url = "https://www.who.int/emergencies/disease-outbreak-news/item/2026-DON629";
  const [event] = normalizeWho({ value: [report({ ItemDefaultUrl: url })] });
  assert.equal(event.props.url, url);
});

test("the longest country name wins over a substring", () => {
  const [event] = normalizeWho({ value: [report({ Title: "Outbreak - Papua New Guinea" })] });
  assert.equal(event.admin0, "PNG");
});
