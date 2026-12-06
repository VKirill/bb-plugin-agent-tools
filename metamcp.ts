// Reads MCP gateway servers from either MCPHub (samanhappy/mcphub) over its
// `/api/servers` (+ optional `/api/groups`) REST API, or legacy MetaMCP
// (metatool-ai) over its per-namespace OpenAPI endpoint.
// Keep this module free of Node imports so `app.tsx` can reuse `matchesGateway`.

export type GatewayProvider = "mcphub" | "metamcp";
export type GatewayType = "auto" | GatewayProvider;
export type GatewayServerStatus = "connected" | "disconnected" | "disabled";

export interface MetaMcpServer {
  readonly name: string;
  readonly tools: number;
  readonly status?: GatewayServerStatus;
  readonly enabled?: boolean;
  readonly error?: string | null;
}

export interface MetaMcpNamespace {
  readonly namespace: string;
  readonly url: string;
  readonly servers: MetaMcpServer[];
  readonly error: string | null;
  readonly fetchedAt: number;
  readonly provider?: GatewayProvider;
}

export interface FetchGatewayOptions {
  readonly provider?: GatewayType;
  readonly fetchImpl?: typeof fetch;
}

const LEGACY_NAMESPACE_RE = /\/metamcp\/([^/]+)(?:\/|$)/i;
const MCPHUB_ENDPOINT_RE = /\/(mcp|sse)(?:\/([^/?#]+))?(?:[/?#]|$)/i;

/** Strips endpoint suffixes (`/mcp/smart`, `/metamcp/<ns>/mcp`, etc.) to get the API origin/root. */
export function normalizeGatewayRoot(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  return trimmed
    .replace(/\/metamcp\/[^/]+(?:\/.*)?$/i, "")
    .replace(/\/api\/(?:servers|groups|openapi\.json)$/i, "")
    .replace(/\/(?:mcp|sse)(?:\/.*)?$/i, "")
    .replace(/\/+$/, "");
}

/** Extracts `origin` (scheme + host + port) in lowercase, or null if not a valid URL. */
export function gatewayOrigin(rawUrl: string | undefined): string | null {
  if (rawUrl === undefined || rawUrl.trim() === "") return null;
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return null;
  }
}

/** Extracts the legacy MetaMCP namespace from a URL like `.../metamcp/<ns>/...`. */
export function legacyNamespaceOf(rawUrl: string | undefined): string | null {
  const match = rawUrl?.match(LEGACY_NAMESPACE_RE);
  return match ? match[1]! : null;
}

/**
 * Checks whether a CLI MCP server entry points to a fetched remote gateway.
 * Works for both MCPHub (direct CLI HTTP connections to `/mcp/smart`, `/mcp`,
 * `/mcp/<group>`, or via alias URL) and legacy MetaMCP (`/metamcp/<ns>/`).
 */
export function matchesGateway(
  server: { name?: string; url?: string; headers?: Record<string, string> },
  remote: Pick<MetaMcpNamespace, "namespace" | "url" | "provider">,
): boolean {
  if (remote.provider !== "mcphub") {
    return legacyNamespaceOf(server.url) === remote.namespace;
  }
  const url = server.url;
  if (url === undefined || url.trim() === "") return false;
  if (LEGACY_NAMESPACE_RE.test(url)) return false;

  const remoteOrigin = gatewayOrigin(remote.url);
  const serverOrigin = gatewayOrigin(url);
  const endpointMatch = url.match(MCPHUB_ENDPOINT_RE);
  const routeSegment = endpointMatch?.[2]?.toLowerCase() ?? null;

  const authHeader =
    server.headers?.Authorization ??
    server.headers?.authorization ??
    "";
  const looksLikeMcpHub =
    (remoteOrigin !== null && serverOrigin === remoteOrigin && endpointMatch !== null) ||
    /\bmcphub_/i.test(authHeader) ||
    server.name?.toLowerCase() === "mcphub" ||
    routeSegment === "smart";

  if (!looksLikeMcpHub) return false;

  // Whole-hub view (`mcphub` / `smart`) matches any MCPHub route on the client.
  const target = remote.namespace.toLowerCase();
  if (target === "mcphub" || target === "smart") return true;
  // Specific group view matches `/mcp/<group>`, `/mcp/smart`, or `/mcp` (all tools).
  return routeSegment === null || routeSegment === "smart" || routeSegment === target;
}

/**
 * Picks the gateway protocol from strong URL/key hints, or returns null when
 * an HTTP probe is needed to tell MCPHub from legacy MetaMCP.
 */
export function detectGatewayProvider(
  baseUrl: string,
  apiKey: string,
  configured: GatewayType = "auto",
): GatewayProvider | null {
  if (configured === "mcphub" || configured === "metamcp") return configured;
  const trimmedKey = apiKey.trim();
  const trimmedUrl = baseUrl.trim();
  if (trimmedKey.startsWith("mcphub_")) return "mcphub";
  if (trimmedKey.startsWith("sk_mt_")) return "metamcp";
  if (LEGACY_NAMESPACE_RE.test(trimmedUrl)) return "metamcp";
  if (MCPHUB_ENDPOINT_RE.test(trimmedUrl)) return "mcphub";
  return null;
}

interface RawMcpHubServer {
  name?: unknown;
  status?: unknown;
  enabled?: unknown;
  error?: unknown;
  tools?: unknown;
}

interface RawMcpHubGroup {
  name?: unknown;
  servers?: unknown;
}

function parseMcpHubServers(payload: unknown): MetaMcpServer[] | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as { success?: unknown; data?: unknown };
  if (record.success !== true || !Array.isArray(record.data)) return null;
  const servers: MetaMcpServer[] = [];
  for (const item of record.data as RawMcpHubServer[]) {
    if (item === null || typeof item !== "object" || typeof item.name !== "string" || item.name === "") {
      continue;
    }
    const enabled = item.enabled !== false;
    const status: GatewayServerStatus = !enabled
      ? "disabled"
      : item.status === "connected"
        ? "connected"
        : "disconnected";
    const error =
      typeof item.error === "string" && item.error.trim() !== "" ? item.error.trim() : null;
    servers.push({
      name: item.name,
      tools: Array.isArray(item.tools) ? item.tools.length : 0,
      status,
      enabled,
      error,
    });
  }
  return servers.sort((a, b) => a.name.localeCompare(b.name));
}

function parseMcpHubGroups(payload: unknown): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return groups;
  const record = payload as { success?: unknown; data?: unknown };
  if (record.success !== true || !Array.isArray(record.data)) return groups;
  for (const item of record.data as RawMcpHubGroup[]) {
    if (item === null || typeof item !== "object" || typeof item.name !== "string" || item.name === "") {
      continue;
    }
    const members = new Set<string>();
    if (Array.isArray(item.servers)) {
      for (const entry of item.servers) {
        if (typeof entry === "string" && entry !== "") members.add(entry);
        else if (entry !== null && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string") {
          members.add((entry as { name: string }).name);
        }
      }
    }
    groups.set(item.name, members);
  }
  return groups;
}

export async function fetchMcpHub(
  baseUrl: string,
  apiKey: string,
  namespaces: readonly string[] = [],
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<MetaMcpNamespace[]> {
  const root = normalizeGatewayRoot(baseUrl);
  const url = `${root}/api/servers`;
  const fetchedAt = Date.now();
  const base = {
    namespace: "mcphub",
    url: root,
    servers: [] as MetaMcpServer[],
    fetchedAt,
    provider: "mcphub" as const,
  };
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: "application/json" };
  try {
    const response = await fetchImpl(url, { headers, signal });
    if (!response.ok) {
      return [{ ...base, error: `HTTP ${response.status}` }];
    }
    const payload: unknown = await response.json();
    const servers = parseMcpHubServers(payload);
    if (servers === null) {
      return [{ ...base, error: "unexpected MCPHub response" }];
    }

    const requested = namespaces.map((item) => item.trim()).filter((item) => item !== "");
    if (requested.length > 0) {
      try {
        const groupsResponse = await fetchImpl(`${root}/api/groups`, { headers, signal });
        if (groupsResponse.ok) {
          const groups = parseMcpHubGroups(await groupsResponse.json());
          const matched = requested.filter((name) => groups.has(name));
          if (matched.length > 0) {
            return matched.map((groupName) => {
              const allowed = groups.get(groupName)!;
              return {
                namespace: groupName,
                url: `${root}/mcp/${encodeURIComponent(groupName)}`,
                servers: servers.filter((server) => allowed.has(server.name)),
                error: null,
                fetchedAt,
                provider: "mcphub",
              };
            });
          }
        }
      } catch {
        // Optional groups lookup: fall back to the full hub list below.
      }
    }

    return [{ ...base, servers, error: null }];
  } catch (cause) {
    return [{ ...base, error: cause instanceof Error ? cause.message : String(cause) }];
  }
}

export async function fetchNamespace(
  baseUrl: string,
  namespace: string,
  apiKey: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<MetaMcpNamespace> {
  const root = normalizeGatewayRoot(baseUrl);
  const url = `${root}/metamcp/${encodeURIComponent(namespace)}/api/openapi.json`;
  const base = {
    namespace,
    url,
    servers: [] as MetaMcpServer[],
    fetchedAt: Date.now(),
    provider: "metamcp" as const,
  };
  try {
    const response = await fetchImpl(url, {
      headers: { "X-API-Key": apiKey, Accept: "application/json" },
      signal,
    });
    if (!response.ok) {
      return { ...base, error: `HTTP ${response.status}` };
    }
    const document = (await response.json()) as { paths?: Record<string, unknown> };
    const counts = new Map<string, number>();
    for (const route of Object.keys(document.paths ?? {})) {
      const tool = route.replace(/^\//, "");
      const cut = tool.indexOf("__");
      const server = cut === -1 ? "(без сервера)" : tool.slice(0, cut);
      counts.set(server, (counts.get(server) ?? 0) + 1);
    }
    const servers = [...counts.entries()]
      .map(([name, tools]) => ({ name, tools }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { ...base, servers, error: null };
  } catch (cause) {
    return { ...base, error: cause instanceof Error ? cause.message : String(cause) };
  }
}

export async function fetchGateway(
  baseUrl: string,
  namespaces: readonly string[],
  apiKey: string,
  signal?: AbortSignal,
  options?: FetchGatewayOptions,
): Promise<MetaMcpNamespace[]> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const detected = detectGatewayProvider(baseUrl, apiKey, options?.provider ?? "auto");
  if (detected === "mcphub") {
    return fetchMcpHub(baseUrl, apiKey, namespaces, signal, fetchImpl);
  }
  if (detected === "metamcp") {
    const list = namespaces.length > 0 ? namespaces : ["secondary"];
    return Promise.all(
      list.map((namespace) => fetchNamespace(baseUrl, namespace, apiKey, signal, fetchImpl)),
    );
  }

  // Ambiguous URL + key in auto mode: probe MCPHub `/api/servers` first, and
  // fall back to legacy MetaMCP if the host is not an MCPHub instance.
  const root = normalizeGatewayRoot(baseUrl);
  try {
    const probe = await fetchImpl(`${root}/api/servers`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal,
    });
    if (probe.ok) {
      const payload: unknown = await probe.json().catch(() => null);
      if (parseMcpHubServers(payload) !== null) {
        return fetchMcpHub(baseUrl, apiKey, namespaces, signal, fetchImpl);
      }
    }
  } catch {
    // Fall through to legacy MetaMCP so connection errors are reported normally.
  }

  const list = namespaces.length > 0 ? namespaces : ["secondary"];
  return Promise.all(
    list.map((namespace) => fetchNamespace(baseUrl, namespace, apiKey, signal, fetchImpl)),
  );
}
