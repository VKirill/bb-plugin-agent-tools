import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectGatewayProvider,
  fetchGateway,
  fetchMcpHub,
  matchesGateway,
  normalizeGatewayRoot,
} from "../metamcp.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("normalizeGatewayRoot strips MCPHub, MetaMCP, and API path suffixes", () => {
  assert.equal(normalizeGatewayRoot("http://10.8.0.1:12009/"), "http://10.8.0.1:12009");
  assert.equal(normalizeGatewayRoot("http://10.8.0.1:12009/mcp/smart"), "http://10.8.0.1:12009");
  assert.equal(normalizeGatewayRoot("http://10.8.0.1:12009/mcp"), "http://10.8.0.1:12009");
  assert.equal(normalizeGatewayRoot("https://metamcp.example.com/api/servers"), "https://metamcp.example.com");
  assert.equal(
    normalizeGatewayRoot("http://10.8.0.1:12008/metamcp/secondary/mcp"),
    "http://10.8.0.1:12008",
  );
});

test("detectGatewayProvider infers MCPHub and legacy MetaMCP from key and URL hints", () => {
  assert.equal(detectGatewayProvider("https://gw.example.com", "mcphub_secret"), "mcphub");
  assert.equal(detectGatewayProvider("https://gw.example.com", "sk_mt_secret"), "metamcp");
  assert.equal(detectGatewayProvider("http://10.8.0.1:12009/mcp/smart", "token"), "mcphub");
  assert.equal(detectGatewayProvider("http://10.8.0.1:12008/metamcp/secondary/mcp", "token"), "metamcp");
  assert.equal(detectGatewayProvider("https://gw.example.com", "generic-jwt"), null);
  assert.equal(detectGatewayProvider("https://gw.example.com", "sk_mt_secret", "mcphub"), "mcphub");
  assert.equal(detectGatewayProvider("https://gw.example.com", "mcphub_secret", "metamcp"), "metamcp");
});

test("fetchMcpHub parses connected, disconnected-with-error, and disabled servers", async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("Authorization") });
    if (url === "http://10.8.0.1:12009/api/servers") {
      return jsonResponse({
        success: true,
        data: [
          { name: "github", status: "connected", enabled: true, error: null, tools: [{}, {}, {}] },
          {
            name: "mcp-books",
            status: "disconnected",
            enabled: true,
            error: "ProtocolError",
            tools: [],
          },
          { name: "discord-web", status: "disconnected", enabled: false, error: null, tools: [] },
        ],
      });
    }
    if (url === "http://10.8.0.1:12009/api/groups") {
      return jsonResponse({ success: true, data: [] });
    }
    return new Response("not found", { status: 404 });
  };

  const result = await fetchMcpHub("http://10.8.0.1:12009/mcp/smart", "mcphub_abc", ["secondary"], undefined, fakeFetch);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.provider, "mcphub");
  assert.equal(result[0]!.namespace, "mcphub");
  assert.equal(result[0]!.url, "http://10.8.0.1:12009");
  assert.equal(result[0]!.error, null);
  assert.deepEqual(result[0]!.servers, [
    { name: "discord-web", tools: 0, status: "disabled", enabled: false, error: null },
    { name: "github", tools: 3, status: "connected", enabled: true, error: null },
    { name: "mcp-books", tools: 0, status: "disconnected", enabled: true, error: "ProtocolError" },
  ]);
  assert.equal(calls[0]!.auth, "Bearer mcphub_abc");
});

test("fetchMcpHub filters by configured MCPHub groups when those groups exist", async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === "http://10.8.0.1:12009/api/servers") {
      return jsonResponse({
        success: true,
        data: [
          { name: "github", status: "connected", enabled: true, tools: [{}] },
          { name: "ohmy-seo", status: "connected", enabled: true, tools: [{}, {}] },
        ],
      });
    }
    if (url === "http://10.8.0.1:12009/api/groups") {
      return jsonResponse({
        success: true,
        data: [{ name: "seo", servers: ["ohmy-seo"] }],
      });
    }
    return new Response("not found", { status: 404 });
  };

  const result = await fetchMcpHub("http://10.8.0.1:12009", "mcphub_abc", ["seo"], undefined, fakeFetch);
  assert.equal(result.length, 1);
  assert.equal(result[0]!.namespace, "seo");
  assert.equal(result[0]!.url, "http://10.8.0.1:12009/mcp/seo");
  assert.deepEqual(result[0]!.servers.map((s) => s.name), ["ohmy-seo"]);
});

test("fetchGateway auto-detects MCPHub via probe and falls back to legacy MetaMCP", async () => {
  const hubFetch: typeof fetch = async (input) => {
    if (String(input) === "https://gw.example.com/api/servers") {
      return jsonResponse({
        success: true,
        data: [{ name: "gmail", status: "connected", enabled: true, tools: [{}] }],
      });
    }
    return new Response("not found", { status: 404 });
  };
  const hub = await fetchGateway("https://gw.example.com", [], "opaque-token", undefined, {
    fetchImpl: hubFetch,
  });
  assert.equal(hub[0]!.provider, "mcphub");
  assert.deepEqual(hub[0]!.servers.map((s) => s.name), ["gmail"]);

  const legacyFetch: typeof fetch = async (input) => {
    if (String(input) === "https://legacy.example.com/metamcp/secondary/api/openapi.json") {
      return jsonResponse({
        paths: { "/github__list_issues": {}, "/github__get_pr": {}, "/gmail__search": {} },
      });
    }
    return new Response("not found", { status: 404 });
  };
  const legacy = await fetchGateway("https://legacy.example.com", ["secondary"], "opaque-token", undefined, {
    fetchImpl: legacyFetch,
  });
  assert.equal(legacy[0]!.provider, "metamcp");
  assert.equal(legacy[0]!.namespace, "secondary");
  assert.deepEqual(legacy[0]!.servers, [
    { name: "github", tools: 2 },
    { name: "gmail", tools: 1 },
  ]);
});

test("matchesGateway links CLI entries to MCPHub and legacy MetaMCP accurately", () => {
  const hubRemote = {
    namespace: "mcphub",
    url: "http://10.8.0.1:12009",
    provider: "mcphub" as const,
  };
  const hubHttpsRemote = {
    namespace: "mcphub",
    url: "https://metamcp.vechkasov.pro",
    provider: "mcphub" as const,
  };
  const legacyRemote = {
    namespace: "secondary",
    url: "http://10.8.0.1:12008/metamcp/secondary/api/openapi.json",
    provider: "metamcp" as const,
  };

  assert.equal(
    matchesGateway({ name: "mcphub", url: "http://10.8.0.1:12009/mcp/smart" }, hubRemote),
    true,
  );
  // Matches even when settings use the HTTPS dashboard hostname while CLIs connect over WireGuard IP.
  assert.equal(
    matchesGateway(
      {
        name: "mcphub",
        url: "http://10.8.0.1:12009/mcp/smart",
        headers: { Authorization: "Bearer mcphub_123" },
      },
      hubHttpsRemote,
    ),
    true,
  );
  assert.equal(
    matchesGateway({ name: "gitnexus", url: "http://10.8.0.2:7340/mcp" }, hubRemote),
    false,
  );
  assert.equal(
    matchesGateway({ name: "secondary", url: "http://10.8.0.1:12008/metamcp/secondary/mcp" }, hubRemote),
    false,
  );
  assert.equal(
    matchesGateway({ name: "secondary", url: "http://10.8.0.1:12008/metamcp/secondary/mcp" }, legacyRemote),
    true,
  );
});
