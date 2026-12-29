# CLAUDE.md

Remote MCP server connecting Claude to Acumatica ERP 2025 R2 through the contract-based REST API and OData Generic Inquiries (GIs). Each user signs in with their own Acumatica login, and their Acumatica role controls what they can read.

This is a fork of [hallboys/MCP4Acumatica](https://github.com/hallboys/MCP4Acumatica), taken at 0.57.0. Current version: `0.57.0`.

It runs as one Node container on a DigitalOcean Droplet ([docs/self-hosting-guide.md](docs/self-hosting-guide.md)). The Cloudflare Workers version it came from is no longer supported.

For design rationale and platform findings, search [docs/upstream-notes.md](docs/upstream-notes.md) (large: grep it, don't read it whole). It describes the upstream authors' instances and their Cloudflare deployment, not ours.

## Commands

```bash
npm ci
npm run typecheck
npm test             # unit tests: node --test with TS type-stripping
npm run test:e2e     # builds dist/ and runs it against a fake Acumatica
npm run dev          # build and run locally; needs .env, see .env.example
```

## Architecture

Claude → `/authorize` → Acumatica login → `/callback` → canary-GI access check → `/consent` → `/mcp`.

- `src/server.ts`: entry point (settings, storage, HTTP, shutdown). `src/app.ts`: request handling, OAuth provider wrapper, `/mcp`. `src/server-config.ts`: environment variables.
- `src/mcp-server.ts`: tool registration (upstream's `src/index.ts`). A new instance per request. Every tool runs through `callTool`.
- `src/auth/`: Acumatica OAuth flow and token refresh. Acumatica is the only identity provider.
- `src/lib/`: platform-neutral logic (Acumatica client, host guard, redaction, rate limits, GI registry, config).
- `src/platform/`: SQLite, file and in-process implementations of the platform interfaces, plus the OAuth library shims.
- `src/tools/`: tool definitions and handlers. `src/admin/`, `src/docs/`: admin console and docs site.
- `scripts/`: esbuild bundling, database backup, and offline builders for the schema and docs indexes. `acumatica/`: customization project and GIs to import.

### Platform boundary

Tools and `src/lib/` use `AppEnv` (`src/types/acumatica.ts`), never `Env`. Interfaces: `IKeyValueStore`, `IBlobStore`, `ITokenProvider`, `IAuditLog`.

`@cloudflare/workers-oauth-provider` is written for Workers. `scripts/build.mjs` replaces its runtime import and gives it `guardedFetch`, which refuses private addresses. Never set its `global_fetch_strictly_public` flag without that fetch. The version is pinned; run `npm run test:e2e` before changing it.

## Adding tools

- **Read one record:** add an entry to `GETTER_TOOLS` in `src/tools/getter-registry.ts`.
- **Write:** add an entry to `WRITER_TOOLS` in `src/tools/writer-registry.ts`. Set `keyField` and keep the field allowlists narrow. Keep the kill-switch, dry-run and audit steps.
- Tool counts appear in `README.md`, `docs/` and `src/docs/docs-handler.ts`; update them.

## Rules that are easy to break

**Tools**
- Tool parameters must be simple Zod strings (`z.string()`, `.optional()`, `.default()`). Numbers, records and `unknown` stop tools appearing in clients; parse strings in the handler.
- Every tool needs annotations from `src/tools/tool-annotations.ts`, or Microsoft 365 Copilot silently hides it. Never mark a writer idempotent: a PUT without a key creates a duplicate.
- `skipRedaction` is only for tools that cannot return tenant data.
- List tools never paginate. At the cap they return a truncation envelope telling the model to ask for a narrower filter.

**Auth and Acumatica calls**
- Every request to Acumatica goes through `acumaticaFetch()` (`src/lib/acumatica-target.ts`), which enforces the host/tenant guard.
- Acumatica rotates the refresh token on every use. Refreshes must be serialized per user, or users get logged out. `LocalTokenManager` does this in memory, so never run two processes on one data folder.
- Request the `api` scope, not `api:concurrent_access`. `offline_access` is required for refresh tokens.
- Keep the OAuth `state` cookie check, and keep the state record single-use.
- Acumatica SaaS returns 401 for any unauthenticated path, so a 401 does not prove a tenant or endpoint exists.

**Data correctness**
- The contract API is OData v3 (`substringof`); the GI endpoint is OData v4 (`contains`). Don't share filter guidance between them.
- `substringof(...) eq true` silently returns nothing; `normalizeODataFilter()` strips the `eq true`.
- PurchaseOrder, Shipment and PhysicalInventoryCount can't be filtered reliably on non-key fields. Only a GI can, if the GI tools are on.
- An empty 2xx body is an error, not "no rows".
- Field values arrive as `{value: X}`. Use `unwrapFields()` / `wrapFields()`. `unwrapFields()` drops `custom` fields on purpose.

**Long-running process**
- Module-level state lives until a restart. Give caches an expiry (see `gi-registry-build.ts`).
- Trust only `CLIENT_IP_HEADER` for the client address; `app.ts` sets it.
- Anything cached from a user's Acumatica call must be keyed by username, unless it is only metadata.
- Work that must survive a restart (tool calls, token refreshes) is wrapped in `track()` from `src/lib/in-flight.ts`.
- All users share one thread. Bound the size of anything parsed from an anonymous request; limits are in `src/app.ts`.
- Audit events go through `src/lib/logger.ts`, which also writes them to disk. Plain `console.log` is not kept.

**Tests**
- Tests run in strip-only mode: modules under test can't use extensionless runtime imports or constructor parameter properties. Keep tested modules import-free, or import siblings with an explicit `.ts`. `src/lib/rate-limiter.ts` must have no runtime imports.

## GI Tool Gating & Registry

The three GI tools (`GI_TOOL_NAMES`) are disabled unless `ACUMATICA_GI_TOOLS=true`. Text shown to the model must not recommend them while they are off. The `MCPAccess` login check doesn't use them. The rest of this section applies when they are on.

A parameterized GI queried without its parameters returns wrong data with no error, so GIs are opt-in. With no registry, discovery returns nothing but a GI can still be run by exact name. With a registry, only GIs tagged `ExposedToMCP` are allowed. Parameterized GIs are refused unless `ACUMATICA_GI_PARAMETERS=true`. Setup: [docs/generic-inquiries.md](docs/generic-inquiries.md) and [acumatica/README.md](acumatica/README.md).

## Configuration

- Settings and secrets live in `.env` (gitignored); `.env.example` is the template. This repo is public: never commit real hosts, tenants, IDs, secrets or tenant data.
- Secrets: `ACUMATICA_CLIENT_ID`, `ACUMATICA_CLIENT_SECRET`, `COOKIE_ENCRYPTION_KEY`, `ADMIN_SECRET`.
- Settings changed in `/docs/admin/settings` are stored under `config:*` and override environment variables from the next request.
- Upstream's variable list is in `docs/upstream-notes.md` → Configuration. The sandbox guard (`ACUMATICA_PRODUCTION_HOST` and related) is explained in `README.md`.

## Acumatica Version Upgrades

Follow [docs/upgrading-acumatica.md](docs/upgrading-acumatica.md). When a change depends on the Acumatica version, add its upgrade step there.

## Working with upstream

`upstream` is fetch-only and doesn't pull tags. To review updates:

```bash
git fetch upstream
git log --oneline main..upstream/main
```

Upstream changes to `src/index.ts` belong in `src/mcp-server.ts`.

Keep Hall Boys copyright headers. When you change an upstream source file, add `// Modified for the DOMCP4Acumatica fork.` under the copyright line. New files get only `// SPDX-License-Identifier: Apache-2.0`.

## Commit / Push / Tag Checklist

1. Run the type check, unit tests and end-to-end tests.
2. Update the affected docs.
3. For a release, add a `CHANGELOG.md` entry and set the version in `package.json`, `package-lock.json`, `CLAUDE.md`, `src/mcp-server.ts`, `src/docs/docs-handler.ts` and `docs/tool-reference.md`.
4. To tag, run the **Release** workflow in GitHub Actions (`25R2-X.Y.Z`). It creates the tag and the GitHub Release. Pushing a tag by hand creates no Release.
