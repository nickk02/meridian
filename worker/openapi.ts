// Machine-readable description of the public read API, plus llms.txt for agents.

const iso3Param = {
  name: "iso3", in: "path", required: true,
  schema: { type: "string", pattern: "^[A-Za-z]{3}$" },
  description: "ISO 3166-1 alpha-3 country code",
};
const ok = (description: string) => ({ "200": { description } });

export const OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Meridian API",
    version: "0.1.0",
    description:
      "Read-only API over typed public-source events, correlated incidents and a country risk index. Every object carries its source, fetch time and a confidence that decays with age. Links are correlations, not causes.",
    license: { name: "AGPL-3.0-only" },
  },
  paths: {
    "/api/objects": { get: { summary: "Typed events", parameters: [
      { name: "type", in: "query", schema: { type: "string" } },
      { name: "since", in: "query", schema: { type: "number" }, description: "epoch ms" },
      { name: "limit", in: "query", schema: { type: "integer", maximum: 5000 } },
    ], responses: ok("Array of events") } },
    "/api/object/{id}": { get: { summary: "One event with neighbors and provenance", parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string" } },
    ], responses: ok("Event detail") } },
    "/api/links": { get: { summary: "Derived links, each with a stated basis", responses: ok("Array of links") } },
    "/api/incidents": { get: { summary: "Same-type spatio-temporal incidents", responses: ok("Array of incidents") } },
    "/api/incidents/cross-domain": { get: { summary: "Co-causal cross-domain incidents", responses: ok("Array of incidents") } },
    "/api/risk": { get: { summary: "Countries ranked by risk score", description: "Score 0-100 from recent events. Lists top contributing events per country. Not a forecast; a country with no feed coverage scores 0. Each domain contributes at most a fixed share, but countries with denser feeds (the US via NWS) still read higher.", responses: ok("Array of country risk records") } },
    "/api/risk/{iso3}": { get: { summary: "Risk for one country", parameters: [iso3Param], responses: { ...ok("Country risk record"), "404": { description: "No recent events" } } } },
    "/api/brief/{iso3}": { get: { summary: "Grounded country brief", description: "Workers AI summary whose every sentence cites the events it relies on.", parameters: [iso3Param], responses: { ...ok("Brief with citations"), "404": { description: "No grounded brief available" } } } },
    "/mcp": { post: { summary: "MCP server (Streamable HTTP, JSON-RPC 2.0)", description: "Tools: list_events, list_country_risk, get_country_risk, get_country_brief, list_incidents.", responses: ok("JSON-RPC response") } },
  },
};

export const LLMS_TXT = `# Meridian

> Live public feeds turned into typed events with source and confidence, linked by stated basis. Read-only API and MCP server. Correlation is not causation.

- OpenAPI: /api/openapi.json
- MCP (Streamable HTTP): /mcp
- Country risk index: /api/risk (score 0-100 from recent events, with the events behind it; not a forecast)
- Grounded briefs: /api/brief/{iso3} (every sentence cites events)
- Events: /api/objects, incidents: /api/incidents and /api/incidents/cross-domain
`;
