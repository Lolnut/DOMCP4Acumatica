# CLAUDE.md

Remote MCP server connecting Claude to Acumatica ERP 2025 R2 through the contract-based REST API and OData Generic Inquiries (GIs). Each user signs in with their own Acumatica login, and their Acumatica role controls what they can read.

This is a fork of [hallboys/MCP4Acumatica](https://github.com/hallboys/MCP4Acumatica), taken at 0.57.0. Current version: `0.57.0`.

**Direction:** the primary goal of this fork is to run on DigitalOcean infrastructure instead of Cloudflare. The code today still targets Cloudflare Workers only. Don't add new Cloudflare dependencies; put platform-specific code behind the interfaces below. Plan: [docs/digitalocean-port-plan.md](docs/digitalocean-port-plan.md).

For design rationale and platform findings, search [docs/upstream-notes.md](docs/upstream-notes.md) (large: grep it, don't read it whole). It describes the upstream authors' instances and deployments, not ours.

## Commands

```bash
npm ci
npx tsc --noEmit     # type check
npm test             # node --test with TS type-stripping
npx wrangler dev     # local dev (Cloudflare runtime); needs .dev.vars, see .dev.vars.example
```

## Architecture

Claude → `/authorize` → Acumatica login → `/callback` → canary-GI access check → `/consent` → `/mcp`.

- `src/index.ts`: entry point, OAuth provider wrapper, MCP server and tool registration. Every tool runs through `callTool`.
- `src/auth/`: Acumatica OAuth flow and token refresh. Acumatica is the only identity provider.
- `src/token-manager.ts`: serializes token refresh per user.
- `src/lib/`: platform-neutral logic (Acumatica client, host guard, redaction, rate limits, GI registry, config).
- `src/platform/`: Cloudflare implementations of the platform interfaces.
- `src/tools/`: tool definitions and handlers. `src/admin/`, `src/docs/`: admin console and docs site.
- `scripts/`: offline builders for the schema and docs indexes. `acumatica/`: customization project and GIs to import.

### Platform boundary

Tools and `src/lib/` use `AppEnv` (`src/types/acumatica.ts`), never the Cloudflare `Env`. Interfaces: `IKeyValueStore`, `IBlobStore`, `ITokenProvider`.

Still tied to Cloudflare: `@cloudflare/workers-oauth-provider`, `McpAgent` and its Durable Object (sessions, audit-log buffer), the `TokenManager` Durable Object, KV, R2, and Logpush. See [docs/self-hosting-guide.md](docs/self-hosting-guide.md).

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
- Acumatica rotates the refresh token on every use. Refreshes must be serialized per user across all processes, or users get logged out.
- Request the `api` scope, not `api:concurrent_access`. `offline_access` is required for refresh tokens.
- Keep the OAuth `state` cookie check, and keep the state record single-use.
- Acumatica SaaS returns 401 for any unauthenticated path, so a 401 does not prove a tenant or endpoint exists.

**Data correctness**
- The contract API is OData v3 (`substringof`); the GI endpoint is OData v4 (`contains`). Don't share filter guidance between them.
- `substringof(...) eq true` silently returns nothing; `normalizeODataFilter()` strips the `eq true`.
- PurchaseOrder, Shipment and PhysicalInventoryCount can't be filtered reliably on non-key fields. Use a GI.
- An empty 2xx body is an error, not "no rows".
- Field values arrive as `{value: X}`. Use `unwrapFields()` / `wrapFields()`. `unwrapFields()` drops `custom` fields on purpose.

**Cloudflare runtime (until replaced)**
- Don't call `setAlarm()` or override `alarm()` in the `McpAgent` class; use `this.schedule()`. The Durable Object binding must be named `MCP_OBJECT`.

**Tests**
- Tests run in strip-only mode: modules under test can't use extensionless runtime imports or constructor parameter properties. Keep tested modules import-free, or import siblings with an explicit `.ts`. `src/lib/rate-limiter.ts` must have no runtime imports.

## GI Tool Gating & Registry

A parameterized GI queried without its parameters returns wrong data with no error, so GIs are opt-in. With no registry, discovery returns nothing but a GI can still be run by exact name. With a registry, only GIs tagged `ExposedToMCP` are allowed. Parameterized GIs are refused unless `ACUMATICA_GI_PARAMETERS=true`. Setup: [docs/generic-inquiries.md](docs/generic-inquiries.md) and [acumatica/README.md](acumatica/README.md).

## Configuration

- `wrangler.jsonc` is a template with placeholders. This repo is public: never commit real hosts, tenants, IDs, secrets or tenant data. For local values, use `git update-index --skip-worktree wrangler.jsonc`.
- Secrets: `ACUMATICA_CLIENT_ID`, `ACUMATICA_CLIENT_SECRET`, `COOKIE_ENCRYPTION_KEY`, `ADMIN_SECRET`.
- Settings changed in `/docs/admin/settings` are stored under `config:*` and override environment variables.
- The full variable list is in `docs/upstream-notes.md` → Configuration. The sandbox guard (`ACUMATICA_PRODUCTION_HOST` and related) is explained in `README.md`.

## Acumatica Version Upgrades

Follow [docs/upgrading-acumatica.md](docs/upgrading-acumatica.md). When a change depends on the Acumatica version, add its upgrade step there.

## Working with upstream

`upstream` is fetch-only and doesn't pull tags. To review updates:

```bash
git fetch upstream
git log --oneline main..upstream/main
```

Keep Hall Boys copyright headers. When you change an upstream source file, add `// Modified for the DOMCP4Acumatica fork.` under the copyright line. New files get only `// SPDX-License-Identifier: Apache-2.0`.

## Commit / Push / Tag Checklist

1. Run the type check and tests.
2. Update the affected docs.
3. For a release, add a `CHANGELOG.md` entry and set the version in `package.json`, `package-lock.json`, `CLAUDE.md`, `src/index.ts`, `src/docs/docs-handler.ts` and `docs/tool-reference.md`.
4. To tag, run the **Release** workflow in GitHub Actions (`25R2-X.Y.Z`). It creates the tag and the GitHub Release. Pushing a tag by hand creates no Release.
