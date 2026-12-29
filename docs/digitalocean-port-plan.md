# Port plan: Cloudflare Workers to a DigitalOcean Droplet

Status: steps 1 to 6 are done, and step 7 is done locally. Not yet tested: a real Droplet, a real Acumatica tenant, and logging in from a real MCP client. To deploy, follow the [deployment guide](self-hosting-guide.md). This file records the reasons behind the design.

## Target

```
Claude ──HTTPS──▶ Caddy container (TLS) ──▶ Node container ──▶ Acumatica
                                              │
                                              └─ /data volume: app.db (SQLite), logs/, index/
```

One Droplet running Docker Compose. One Node process: token-refresh locks and concurrency limits live in memory, so **do not run a second replica** against the same data.

## Decisions

| Area | Before | After |
|---|---|---|
| OAuth server | `@cloudflare/workers-oauth-provider` | **Keep the same library**, bundled for Node with a small shim. No rewrite of token, PKCE or client-registration logic. |
| MCP endpoint | `McpAgent` Durable Object | MCP SDK web-standard HTTP transport, stateless: a new server object per request |
| Token refresh | `TokenManager` Durable Object | Same logic in an in-process class with one in-flight refresh per user |
| KV (`TOKEN_STORE`, `OAUTH_KV`) | Cloudflare KV | One SQLite file through Node's built-in `node:sqlite`, with expiry and cleanup |
| Audit logs | R2 and Logpush | Daily NDJSON files, appended as each call finishes, with configurable retention |
| Search indexes | R2 | Read-only files in `/data/index` |
| Settings and secrets | `wrangler.jsonc`, `wrangler secret` | `.env` file on the Droplet, checked at startup |
| Build and run | Wrangler | esbuild bundle, multi-stage Dockerfile, Compose, Caddy |

Cloudflare deployment support is removed, not kept alongside. That makes later merges from upstream harder in `src/index.ts` and `src/admin/`; `src/tools/` and most of `src/lib/` stay close to upstream.

### Evidence

A throwaway test ran the OAuth library on Node with in-memory SQLite and the stateless transport. Client registration, authorization code with PKCE, refresh and an authenticated MCP tool call all worked. A wrong PKCE verifier was rejected (400), as was a call with no token (401). It did not cover client metadata URLs (CIMD), real Acumatica login, or real MCP clients.

## Security work the move requires

Cloudflare provided these protections. Each needs a replacement and a test.

1. **Outbound request forgery.** Claude identifies itself with a metadata URL that the server fetches. Cloudflare blocks private addresses for us. On a Droplet, that fetch must refuse private, loopback and link-local addresses (including `169.254.169.254`, the Droplet metadata service), check the address actually connected to, and refuse redirects. The library's safety flag must not be set without this in place.
2. **Client IP.** The admin login throttle trusts `cf-connecting-ip`, which anyone could forge on a Droplet. Use only the address Caddy sets.
3. **Public URL.** OAuth callback URLs are built from the request. Use a fixed `PUBLIC_URL`, and reject other host names.
4. **Data at rest.** The database holds encrypted refresh tokens but plaintext short-lived access tokens. Run as a non-root user with a private data volume, and treat backups as secrets.
5. **Exposure.** Only Caddy publishes ports. The firewall allows 80 and 443, with SSH restricted.
6. **Request limits.** Set body-size and timeout limits that Cloudflare applied by default.

## Steps

1. **Storage.** SQLite key-value store, file blob store and file audit log, with tests for expiry, listing and restart.
2. **Token manager.** Move the refresh logic out of the Durable Object. Test that simultaneous calls cause one refresh, and that a new login wins over an old refresh.
3. **Server.** Split tool registration out of `src/index.ts`, then add the Node entry point, OAuth shim, guarded fetch, public URL handling and clean shutdown.
4. **Admin and docs pages.** Switch storage, log viewer and preflight text to the new interfaces.
5. **Packaging.** Dockerfile, Compose file, Caddyfile, `.env.example`, health check, and backup and restore instructions.
6. **Remove Cloudflare.** Delete Wrangler config, Durable Objects, KV and R2 adapters, `setup.sh`, `install.sh` and the deploy button. Rewrite the README setup, self-hosting guide and architecture docs.
7. **Verify.** Existing tests, an end-to-end test against a fake Acumatica, and a container run locally. Then a sandbox tenant and a real Claude connection.

## Needed before going live

- A domain name pointing at the Droplet
- The Droplet (2 GB RAM is a reasonable start; not measured)
- An Acumatica sandbox, with a Connected Application whose redirect URI is `https://<domain>/callback`, and the `MCPAccess` inquiry
- Confirmation that the Droplet can reach Acumatica, including any IP allowlist

## Risks

- **Stateless MCP:** no current tool needs sessions, but Claude, ChatGPT and Copilot each need a connection test.
- **OAuth library updates:** it is written for Workers. Pin the exact version and rerun the end-to-end test before upgrading.
- **Single Droplet:** restarts cause brief downtime, and losing the volume signs everyone out and loses audit logs. Backups cover this.
