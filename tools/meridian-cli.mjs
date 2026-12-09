#!/usr/bin/env node
// Command-line client for a Meridian deployment. No dependencies.
//   node tools/meridian-cli.mjs risk [ISO3]
//   node tools/meridian-cli.mjs events [--type SEISMIC] [--limit 20]
//   node tools/meridian-cli.mjs incidents [--cross]
//   node tools/meridian-cli.mjs brief ISO3
// Base URL comes from MERIDIAN_URL (default http://localhost:8787). Add --json for raw output.

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const v = args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true;
  args.splice(i, v === true ? 1 : 2);
  return v;
};
const raw = flag("json") === true;
const type = flag("type");
const limit = flag("limit");
const cross = flag("cross") === true;
const [cmd, arg] = args;
const base = (process.env.MERIDIAN_URL ?? "http://localhost:8787").replace(/\/$/, "");

async function get(path) {
  const res = await fetch(base + path);
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

const when = (ts) => new Date(ts).toISOString().slice(0, 16).replace("T", " ") + "Z";

try {
  let data;
  let text;
  if (cmd === "risk" && arg) {
    data = await get(`/api/risk/${encodeURIComponent(arg)}`);
    text = `${data.iso3}  ${data.score}/100  ${data.band}  24h ${data.change24h >= 0 ? "+" : ""}${data.change24h}\n` +
      data.top.map((t) => `  ${t.points.toFixed(2)}  ${t.name}  (${t.domain}, ${t.source})`).join("\n");
  } else if (cmd === "risk") {
    data = await get(`/api/risk?limit=${limit ?? 25}`);
    text = data.map((r) => `${r.iso3}  ${String(r.score).padStart(3)}  ${r.band.padEnd(8)} ${r.change24h >= 0 ? "+" : ""}${r.change24h}`).join("\n");
  } else if (cmd === "events") {
    const q = new URLSearchParams({ limit: String(limit ?? 20) });
    if (type) q.set("type", String(type));
    data = await get(`/api/objects?${q}`);
    text = data.map((o) => `${when(o.ts)}  ${o.type.padEnd(9)} ${o.admin0 ?? "---"}  ${o.name}  [${o.source}]`).join("\n");
  } else if (cmd === "incidents") {
    data = await get(cross ? "/api/incidents/cross-domain" : "/api/incidents");
    text = data.map((i) => `${when(i.t_start)}  ${i.member_count} events  ${i.label}`).join("\n");
  } else if (cmd === "brief" && arg) {
    data = await get(`/api/brief/${encodeURIComponent(arg)}`);
    text = `${data.text}\n` + data.citations.map((c) => `  ${c.ref}: ${c.name} (${c.source})`).join("\n");
  } else {
    console.error("usage: meridian-cli.mjs risk [ISO3] | events [--type T] [--limit N] | incidents [--cross] | brief ISO3 [--json]");
    process.exit(2);
  }
  console.log(raw ? JSON.stringify(data, null, 2) : text);
} catch (e) {
  console.error(String(e.message ?? e));
  process.exit(1);
}
