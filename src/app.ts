// SPDX-License-Identifier: Apache-2.0

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { AcumaticaAuthHandler } from "./auth/acumatica-auth-handler";
import type { IAuditLog } from "./lib/audit-log";
import type { IBlobStore } from "./lib/blob-store";
import { CLIENT_IP_HEADER, rateLimitKey } from "./lib/client-ip";
import type { ITokenManager } from "./lib/token-provider";
import { AcumaticaMcpServer } from "./mcp-server";
import { OAuthKv, type SqliteStore } from "./platform/sqlite-store";
import type { ServerConfig } from "./server-config";
import type { AppEnv, AuthProps, Env } from "./types/acumatica";

/** Large enough for a pasted Generic Inquiry export. Caddy enforces the same limit. */
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;
/** Everything else is a short form or JSON object, mostly from anonymous callers. */
const MAX_BODY_BYTES = 16 * 1024;
/**
 * The OAuth library's form parsing takes quadratic time or worse in the number
 * of fields. All users share one thread, so a long form would stop the server.
 */
const MAX_FORM_FIELDS = 50;

/** Client registration is open to anyone, so cap how fast one address can do it. */
const REGISTRATIONS_PER_HOUR = 60;
/**
 * Per address, across the login endpoints, which anyone can call. High because
 * an office, or Claude's own servers, can share one address.
 */
const LOGIN_REQUESTS_PER_MINUTE = 300;
const LOGIN_PATHS = new Set(["/authorize", "/callback", "/consent", "/token", "/register"]);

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
      // Read only now that the library has checked the token: strangers must not
      // be able to fill the memory with large bodies.
      let body: Uint8Array<ArrayBuffer> | null | undefined;
      try {
        body = await readBody(request, MAX_MCP_BODY_BYTES);
      } catch {
        return new Response("Incomplete request", { status: 400 });
      }
      if (body === null) return new Response("Request too large", { status: 413 });

      const mcp = new AcumaticaMcpServer(appEnv, ctx.props as AuthProps, revokeUserGrants);
      await mcp.init();
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.server.connect(transport);
      return transport.handleRequest(
        new Request(request.url, { method: "POST", headers: request.headers, body, signal: request.signal })
      );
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

  const allowRegistration = windowLimit(REGISTRATIONS_PER_HOUR, 3_600_000);
  const allowLoginRequest = windowLimit(LOGIN_REQUESTS_PER_MINUTE, 60_000);

  return async (request, peerAddress) => {
    const url = new URL(request.url);

    // No route starts with "//", and such a path can be misread as a host name.
    // No route needs "%" either, and Hono decodes it: "/%61uthorize" would reach
    // the login page without being counted below.
    if (url.pathname.startsWith("//") || url.pathname.includes("%")) {
      return new Response("Not found", { status: 404 });
    }

    if (url.pathname === "/health") {
      store.ping(); // throws, so an unusable database reports unhealthy
      if (!auditLog.isWritable()) return new Response("Audit log can't be written", { status: 503 });
    } else if (url.host !== config.publicUrl.host) {
      // Login redirects and token audiences are built from the public URL.
      return new Response("Unknown host", { status: 421 });
    }

    const clientIp = clientAddress(request, peerAddress, config.trustProxy);
    const limitKey = rateLimitKey(clientIp);
    if (LOGIN_PATHS.has(url.pathname) && !allowLoginRequest(limitKey)) {
      return new Response("Too many requests. Try again in a minute.", { status: 429, headers: { "Retry-After": "60" } });
    }
    if (url.pathname === "/register" && request.method === "POST" && !allowRegistration(limitKey)) {
      return Response.json(
        { error: "temporarily_unavailable", error_description: "Too many client registrations. Try again later." },
        { status: 429, headers: { "Retry-After": "3600" } }
      );
    }

    // The body of an /mcp request is read by mcpHandler, after the token check.
    const isMcp = url.pathname === "/mcp";
    let body: Uint8Array<ArrayBuffer> | null | undefined;
    try {
      body = isMcp ? undefined : await readBody(request, MAX_BODY_BYTES);
    } catch {
      return new Response("Incomplete request", { status: 400 }); // the client went away
    }
    if (body === null) {
      void discardBody(request);
      return new Response("Request too large", { status: 413 });
    }
    if (
      body &&
      request.headers.get("content-type")?.includes("application/x-www-form-urlencoded") &&
      body.filter((byte) => byte === AMPERSAND).length >= MAX_FORM_FIELDS
    ) {
      return new Response("Too many form fields", { status: 400 });
    }

    const headers = new Headers(request.headers);
    headers.set(CLIENT_IP_HEADER, clientIp);

    // TLS ends at the proxy, so the incoming URL says http. Handlers build
    // absolute URLs from request.url; give them the public one.
    // Assigned part by part, so nothing in the path can change the host.
    const publicUrl = new URL(config.publicUrl);
    publicUrl.pathname = url.pathname;
    publicUrl.search = url.search;
    const publicRequest = new Request(publicUrl, {
      method: request.method,
      headers,
      body: isMcp ? request.body : body,
      signal: request.signal,
      redirect: "manual",
      duplex: "half",
    } as RequestInit);

    const response = await provider.fetch(publicRequest, { ...baseEnv }, executionContext());
    if (isMcp) void discardBody(publicRequest); // refused before the body was read
    return response;
  };
}

/** The proxy appends the address it saw, so only the last entry can be trusted. */
function clientAddress(request: Request, peerAddress: string | undefined, trustProxy: boolean): string {
  const forwarded = trustProxy
    ? request.headers.get("x-forwarded-for")?.split(",").pop()?.trim()
    : undefined;
  return (forwarded || peerAddress || "unknown").replace(/^::ffff:/, "");
}

const AMPERSAND = 0x26;

/** The request body, undefined if there is none, or null if it is over the limit. */
async function readBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null | undefined> {
  if (!request.body) return undefined;
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

/**
 * Throw away a body nobody read. Otherwise the HTTP library closes the
 * connection half a second after the reply, just as the client or proxy may be
 * sending its next request on it. It still closes ones that are never finished.
 */
async function discardBody(request: Request): Promise<void> {
  if (!request.body || request.bodyUsed || request.body.locked) return;
  try {
    for await (const _chunk of request.body as unknown as AsyncIterable<Uint8Array>);
  } catch {
    // the client went away
  }
}

/** Fixed-window counter per address. */
function windowLimit(max: number, windowMs: number): (address: string) => boolean {
  let window = 0;
  let counts = new Map<string, number>();
  return (address) => {
    const current = Math.floor(Date.now() / windowMs);
    if (current !== window) {
      window = current;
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
