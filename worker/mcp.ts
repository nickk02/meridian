// Minimal MCP server (Streamable HTTP, stateless JSON responses) over the same
// read paths as the REST API. Read-only: no tool writes anything.

import { listObjects, listIncidents, listCrossIncidents } from "./repo";
import { loadRisk } from "./riskData";
import { getBrief } from "./brief";

export interface McpCtx {
  db: D1Database | undefined;
  cache: KVNamespace | undefined;
  ai: Ai | undefined;
}

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: McpCtx): Promise<unknown>;
}

const clamp = (v: unknown, def: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n) || 1, max) : def;
};
const iso3Of = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null;

function needDb(ctx: McpCtx): D1Database {
  if (!ctx.db) throw new Error("database not bound");
  return ctx.db;
}

export const TOOLS: Tool[] = [
  {
    name: "list_events",
    description:
      "Recent typed events with source, confidence and country. Optional filters: type (for example SEISMIC), since (epoch ms), limit (max 500).",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string" },
        since: { type: "number" },
        limit: { type: "number" },
      },
    },
    run: async (a, ctx) =>
      listObjects(needDb(ctx), {
        type: typeof a.type === "string" ? a.type : undefined,
        since: Number.isFinite(Number(a.since)) && a.since !== undefined ? Number(a.since) : undefined,
        limit: clamp(a.limit, 100, 500),
      }),
  },
  {
    name: "list_country_risk",
    description:
      "Countries ranked by risk score (0-100) with band, 24h change and the top contributing events. Measures hazardous activity seen by Meridian's feeds, not a forecast.",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } },
    run: async (a, ctx) => (await loadRisk(needDb(ctx), ctx.cache, Date.now())).slice(0, clamp(a.limit, 25, 200)),
  },
  {
    name: "get_country_risk",
    description: "Risk score and contributing events for one country by ISO 3166-1 alpha-3 code.",
    inputSchema: { type: "object", properties: { iso3: { type: "string" } }, required: ["iso3"] },
    run: async (a, ctx) => {
      const iso3 = iso3Of(a.iso3);
      if (!iso3) throw new Error("iso3 must be a three-letter code");
      const hit = (await loadRisk(needDb(ctx), ctx.cache, Date.now())).find((r) => r.iso3 === iso3);
      return hit ?? { iso3, score: 0, note: "no recent events in Meridian's feeds for this country" };
    },
  },
  {
    name: "get_country_brief",
    description:
      "Short brief for a country written by Workers AI from its top events. Every sentence cites the events it relies on. Returns null when no grounded brief could be produced.",
    inputSchema: { type: "object", properties: { iso3: { type: "string" } }, required: ["iso3"] },
    run: async (a, ctx) => {
      const iso3 = iso3Of(a.iso3);
      if (!iso3) throw new Error("iso3 must be a three-letter code");
      if (!ctx.ai) throw new Error("AI not bound");
      const risk = (await loadRisk(needDb(ctx), ctx.cache, Date.now())).find((r) => r.iso3 === iso3);
      if (!risk) return null;
      return getBrief(ctx.ai, ctx.cache, risk, Date.now());
    },
  },
  {
    name: "list_incidents",
    description:
      "Correlated incidents. kind is 'same-type' (spatio-temporal clusters) or 'cross-domain' (co-causal events of different types). Correlation, not causation.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["same-type", "cross-domain"] }, limit: { type: "number" } },
    },
    run: async (a, ctx) =>
      a.kind === "cross-domain"
        ? listCrossIncidents(needDb(ctx), clamp(a.limit, 50, 200))
        : listIncidents(needDb(ctx), clamp(a.limit, 50, 200)),
  },
];

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const rpcResult = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: Rpc["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

// Returns null for notifications (no response body).
export async function handleRpc(msg: Rpc, ctx: McpCtx): Promise<unknown | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id, -32600, "invalid request");
  }
  if (msg.id === undefined) return null; // notification
  switch (msg.method) {
    case "initialize":
      return rpcResult(msg.id, {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "meridian", version: "0.1.0" },
      });
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return rpcError(msg.id, -32602, "unknown tool");
      try {
        const data = await tool.run((msg.params?.arguments as Record<string, unknown>) ?? {}, ctx);
        return rpcResult(msg.id, { content: [{ type: "text", text: JSON.stringify(data) }] });
      } catch (e) {
        return rpcResult(msg.id, {
          isError: true,
          content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
        });
      }
    }
    default:
      return rpcError(msg.id, -32601, "method not found");
  }
}
