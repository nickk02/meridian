import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL("../worker/actions.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { ActionBody } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

test("watch and flag actions accept an object id", () => {
  for (const action of ["WATCH", "UNWATCH", "FLAG", "UNFLAG"]) {
    assert.equal(ActionBody.safeParse({ object_id: "EQ-test", action }).success, true);
  }
});

test("annotations require nonempty text", () => {
  for (const payload of [undefined, {}, { text: " " }, { text: 123 }]) {
    assert.equal(ActionBody.safeParse({ object_id: "EQ-test", action: "ANNOTATE", payload }).success, false);
  }
  assert.equal(ActionBody.safeParse({ object_id: "EQ-test", action: "ANNOTATE", payload: { text: "Check source" } }).success, true);
});

test("invalid action names and empty object ids are rejected", () => {
  assert.equal(ActionBody.safeParse({ object_id: "", action: "WATCH" }).success, false);
  assert.equal(ActionBody.safeParse({ object_id: "EQ-test", action: "DELETE" }).success, false);
});
