// SPDX-License-Identifier: Apache-2.0

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { AcumaticaAuthHandler } from "./auth/acumatica-auth-handler";
import type { IAuditLog } from "./lib/audit-log";
import type { IBlobStore } from "./lib/blob-store";
import { CLIENT_IP_HEADER } from "./lib/client-ip";
import type { ITokenManager } from "./lib/token-provider";
import { AcumaticaMcpServer } from "./mcp-server";
import { OAuthKv, type SqliteStore } from "./platform/sqlite-store";
import type { ServerConfig } from "./server-config";
import type { AppEnv, AuthProps, Env } from "./types/acumatica";

/** Large enough for a pasted Generic Inquiry export. Caddy enforces the same limit. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Client registration is open to anyone and each one is stored for good, so
 * cap how fast one address can create them.
 */
const REGISTRATIONS_PER_HOUR = 60;

export interface AppDependencies {
  config: ServerConfig;
  store: SqliteStore;
  tokenManager: ITokenManager;
  auditLog: IAuditLog;
  indexStore: IBlobStore;
}

/** `peerAddress` is the address of the TCP connection (the proxy, when there is one). */
export type App = (request: Request, peerAddress: string | undefined) => Promise<Response>;

/** Everything the server answers, as one function from Request to Response. */
export function createApp({ config, store, tokenManager, auditLog, indexStore }: AppDependencies): App {
  const appEnv = {
    ...config.app,
    store,
    tokenProvider: tokenManager,
    indexStore,
  } as AppEnv;

  // The provider library adds OAUTH_PROVIDER to its copy on each request.
  const baseEnv = {
    ...config.app,
    TOKEN_STORE: store,
    TOKEN_MANAGER: tokenManager,
    AUDIT_LOG: auditLog,
    INDEX_STORE: indexStore,
    OAUTH_KV: new OAuthKv(store),
  } as unknown as Env;

  const mcpHandler = {
    async fetch(request: Request, _env: Env, ctx: { props?: unknown }): Promise<Response> {
      // The library matches "/mcp" as a prefix.
      if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
      // No sessions, so there is no stream to open (GET) and none to end (DELETE).
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      }
      const mcp = new AcumaticaMcpServer(appEnv, ctx.props as AuthProps, revokeUserGrants);
      await mcp.init();
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.server.connect(transport);
      return transport.handleRequest(request);
    },
  };

  const providerOptions = {
    apiRoute: ["/mcp"],
    apiHandler: mcpHandler,
    defaultHandler: AcumaticaAuthHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: ["api"],
  } as unknown as ConstructorParameters<typeof OAuthProvider<Env>>[0];
  const provider = new OAuthProvider<Env>(providerOptions);

  /**
   * Revoke every MCP grant a user has, so each client's next request gets a 401
   * and starts a new login. Used once the user's Acumatica token is dead: all
   * their clients share that one token.
   */
  async function revokeUserGrants(username: string): Promise<void> {
    const api = getOAuthApi(providerOptions, baseEnv);
    let cursor: string | undefined;
    do {
      const page = await api.listUserGrants(username, cursor ? { cursor } : undefined);
      await Promise.allSettled(page.items.map((grant) => api.revokeGrant(grant.id, username)));
      cursor = page.cursor;
    } while (cursor);
  }

  const allowRegistration = hourlyLimit(REGISTRATIONS_PER_HOUR);

  return async (request, peerAddress) => {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      store.ping(); // throws, so an unusable database reports unhealthy
    } else if (url.host !== config.publicUrl.host) {
      // Login redirects and token audiences are built from the public URL.
      return new Response("Unknown host", { status: 421 });
    }

    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
      return new Response("Request too large", { status: 413 });
    }

    const clientIp = clientAddress(request, peerAddress, config.trustProxy);
    if (url.pathname === "/register" && request.method === "POST" && !allowRegistration(clientIp)) {
      return Response.json(
        { error: "temporarily_unavailable", error_description: "Too many client registrations. Try again later." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }

    const headers = new Headers(request.headers);
    headers.set(CLIENT_IP_HEADER, clientIp);

    // TLS ends at the proxy, so the incoming URL says http. Handlers build
    // absolute URLs from request.url; give them the public one.
    const publicRequest = new Request(new URL(url.pathname + url.search, config.publicUrl), {
      method: request.method,
      headers,
      body: request.body,
      signal: request.signal,
      redirect: "manual",
      duplex: "half",
    } as RequestInit);

    return provider.fetch(publicRequest, { ...baseEnv }, executionContext());
  };
}

/** The proxy appends the address it saw, so only the last entry can be trusted. */
function clientAddress(request: Request, peerAddress: string | undefined, trustProxy: boolean): string {
  const forwarded = trustProxy
    ? request.headers.get("x-forwarded-for")?.split(",").pop()?.trim()
    : undefined;
  return (forwarded || peerAddress || "unknown").replace(/^::ffff:/, "");
}

/** Fixed-window counter per address. */
function hourlyLimit(max: number): (address: string) => boolean {
  let hour = 0;
  let counts = new Map<string, number>();
  return (address) => {
    const current = Math.floor(Date.now() / 3_600_000);
    if (current !== hour) {
      hour = current;
      counts = new Map();
    }
    const count = (counts.get(address) ?? 0) + 1;
    counts.set(address, count);
    return count <= max;
  };
}

/** The Workers execution context the provider library expects. */
function executionContext(): Parameters<OAuthProvider<Env>["fetch"]>[2] {
  return {
    waitUntil(promise: Promise<unknown>) {
      promise.catch((err) => console.error("Background task failed:", err));
    },
    passThroughOnException() {},
    props: {},
  } as never;
}
