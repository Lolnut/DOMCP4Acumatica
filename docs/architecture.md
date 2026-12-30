# MCP4Acumatica -- Architecture

Detailed architecture documentation for the MCP4Acumatica.

## Overview

The MCP4Acumatica is a remote [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that runs as a single Node.js process in Docker, behind a Caddy proxy that handles HTTPS. It connects AI assistants (Claude, or any MCP-compatible client) to an [Acumatica ERP](https://www.acumatica.com) 2025 R2 instance via the contract-based REST API.

```
Claude / MCP client
   │  MCP over streamable HTTP, bearer token
   ▼
Caddy (TLS, body-size limit)
   │
   ▼
Node server (src/server.ts → src/app.ts)
   │   host check, client IP, registration limit
   ├─ OAuthProvider        /authorize /token /register, checks tokens on /mcp
   ├─ AcumaticaAuthHandler /callback (login + access gate), /consent, /health, /docs, /docs/admin
   └─ AcumaticaMcpServer   /mcp, a new instance per request
        └─ AcumaticaClient ── LocalTokenManager (one refresh at a time per user)
   │
   ├─ data/app.db   SQLite: user tokens, OAuth state and clients, cache, settings
   ├─ data/logs/    audit log, one NDJSON file per day
   └─ data/index/   optional schema and documentation indexes (read-only)
   │
   ▼  per-user bearer token
Acumatica 25R2
   ├─ Contract-based REST API   /entity/{endpoint}/{version}/...
   └─ OData inquiries           /t/{tenant}/api/odata/gi/...
```

## Components

### 1. OAuthProvider

The `@cloudflare/workers-oauth-provider` package wraps every route. It is written for Cloudflare Workers; `scripts/build.mjs` bundles it for Node. It acts as an **OAuth 2.1 Authorization Server** for MCP clients (Claude), providing:

- **Client ID Metadata Documents (CIMD)** -- a client such as Claude identifies itself with a URL that the server fetches. `src/platform/guarded-fetch.ts` makes that request: HTTPS only, no redirects, and only to public IP addresses
- **Dynamic Client Registration (DCR)** at `/register` -- MCP clients register automatically
- **Token issuance** at `/token` -- issues Bearer tokens for MCP sessions
- **Authorization** at `/authorize` -- redirects to the Acumatica login

This layer is transparent to the MCP tools. By the time a request reaches the MCP server, its bearer token has been checked.

### 2. AcumaticaAuthHandler (Hono App)

A [Hono](https://hono.dev) application that handles the Acumatica OAuth 2.0 authorization code flow:

1. **`/authorize`** -- Builds the Acumatica OAuth authorization URL with `scope=api openid profile email offline_access` and redirects the user to Acumatica's login page
2. **`/callback`** -- Receives the authorization code from Acumatica, exchanges it for access + refresh tokens, identifies the user via OIDC userinfo, performs the **access gate check** (see below), and redirects to the consent page
3. **`/consent`** (GET) -- Displays the **consent interstitial** page explaining AI data processing, audit logging, and field redaction
4. **`/consent`** (POST) -- User acknowledges the consent; tokens are stored and the MCP OAuth flow completes
5. **`/health`** -- Returns server status
6. **`/`** -- Landing page

### 3. AcumaticaMcpServer and LocalTokenManager

The MCP endpoint is stateless: `src/app.ts` creates an `AcumaticaMcpServer` (`src/mcp-server.ts`) and a transport for each request, so there are no sessions to lose on a restart.

- **`init()`** -- Registers the tools and reads the current settings
- **`callTool()`** -- Wrapper that logs, redacts, and turns errors into MCP responses
- **`props.acumaticaUsername`** -- The authenticated user's Acumatica username, set during the OAuth callback

`LocalTokenManager` (`src/platform/local-token-manager.ts`) owns each user's Acumatica token. IdentityServer rotates the refresh token on every use, so two simultaneous refreshes would make one fail and log the user out. The token manager lets concurrent calls for a user share one refresh. The lock is in memory, which is why **only one server process may use a data folder**.

### 4. AcumaticaClient

HTTP client for the Acumatica contract-based REST API. Features:

- **Per-user tokens** -- Gets the user's token from the token manager on each request
- **Automatic retry on 401** -- If a token expires mid-request, fetches a fresh token and retries once
- **Rate limiting** -- Enforced via `withRateLimit()` wrapper (default 3 concurrent, 40/min per user; both configurable from the admin console)
- **Audit logging** -- Every API call is logged with tool name, endpoint, status code, and duration
- **Friendly error messages** -- HTTP errors are translated to human-readable messages

### 5. Database

One SQLite table of keys and values with optional expiry (`src/platform/sqlite-store.ts`), reached through `IKeyValueStore`.

| Purpose | Key Pattern | TTL |
|---------|-------------|-----|
| Per-user Acumatica OAuth tokens (refresh token encrypted) | `user_token:{username}` | 30 days from last refresh |
| Temporary OAuth state during login flow | `acumatica_state:{state}` | 10 minutes |
| Pending consent data during login flow (encrypted) | `consent:{id}` | 5 minutes |
| Cached metadata (entity schemas, GI lists) | `cache:{key}` (inquiry samples and `$metadata` are per user) | 1–24 hours |
| Settings changed in the admin console | `config:{key}` | None |
| Admin sessions and failed logins | `admin_session:{id}`, `admin_login_fail:{ip}` | 24 hours / 15 minutes |
| MCP clients, grants and tokens, kept by `@cloudflare/workers-oauth-provider` | `client:`, `grant:`, `token:` | Managed by library; a client nobody logs in with expires after 7 days |

---

## OAuth Flow

```
MCP Client (Claude)                Server                      Acumatica
       │                             │                             │
       │  1. Connect to /mcp         │                             │
       │──────────────────────────>  │                             │
       │                             │                             │
       │  2. 401 Unauthorized        │                             │
       │  <──────────────────────────│                             │
       │                             │                             │
       │  3. POST /register (DCR)    │                             │
       │──────────────────────────>  │                             │
       │  <── client_id, secret  ────│                             │
       │                             │                             │
       │  4. GET /authorize          │                             │
       │──────────────────────────>  │                             │
       │                             │  5. Redirect to Acumatica   │
       │  <──────── 302 ────────────────────────────────────────>  │
       │                             │                             │
       │                             │        User logs in         │
       │                             │                             │
       │                             │  6. Redirect to /callback   │
       │  <──────── 302 ──────────────────────────────────────── │
       │                             │                             │
       │                             │  7. Exchange code for token │
       │                             │──────────────────────────>  │
       │                             │  <── access + refresh token │
       │                             │                             │
       │                             │  8. OIDC userinfo lookup    │
       │                             │──────────────────────────>  │
       │                             │  <── username, display name │
       │                             │                             │
       │                             │  9. Access gate: query      │
       │                             │     MCPAccess canary GI     │
       │                             │──────────────────────────>  │
       │                             │  <── 200 (can read) or      │
       │                             │      403 (denied)           │
       │                             │                             │
       │                             │  10. If denied → 403 page   │
       │                             │  11. If allowed → /consent  │
       │  <── Consent interstitial ──│                             │
       │                             │                             │
       │     User acknowledges       │                             │
       │──────────────────────────>  │                             │
       │                             │  12. Store token            │
       │                             │  13. Complete OAuth flow    │
       │  <── MCP session active ────│                             │
       │                             │                             │
       │  14. Tool calls via /mcp    │                             │
       │──────────────────────────>  │  15. API call with token    │
       │                             │──────────────────────────>  │
       │                             │  <── JSON response ─────── │
       │  <── MCP tool result ───────│                             │
```

### Key Points

- **Single login.** Users authenticate once with Acumatica (or their configured SSO).
- **No stored passwords.** Only OAuth tokens are stored.
- **Token refresh.** When an access token expires, the server uses the refresh token to get a new one automatically. If the refresh token itself is dead (expired/rotated/revoked), the server revokes the MCP grant so the client transparently re-authenticates rather than failing permanently.
- **API-user seats.** Each active user consumes one Acumatica API-user seat (via the plain `api` scope), auto-released ~1 hour after their last token issuance. See [Acumatica Session & License Model](#acumatica-session--license-model) for how this interacts with the instance's license limits.
- **Acumatica is the sole identity provider.** No separate identity layer.
- **Access gate before access.** After login, a canary GI check verifies the user may use MCP (see Access Control below).
- **Consent required.** Users must acknowledge an AI data processing consent page before the MCP session activates.

---

## Security Model

### Authentication

1. **MCP clients** authenticate via OAuth 2.1 (DCR + authorization code flow)
2. **The server** authenticates with Acumatica via per-user OAuth tokens
3. **Users** log in with their Acumatica credentials (or SSO configured on the Acumatica instance)

### Authorization & Access Control

Acumatica's role-based access control governs what data each user can access -- if a user can't see a record in Acumatica's UI, they can't access it through the MCP server. On top of that, the MCP server adds its own access control layer:

#### Access Gate (Canary GI)

Before a user can access the MCP server, the `/callback` handler runs an **access gate**. It never inspects Acumatica role membership — it uses a **canary Generic Inquiry (GI)** approach, asking only "can this user's token read one designated GI?":

1. A trivial GI named `MCPAccess` is created in Acumatica (SM208000). Its content is irrelevant -- it can be any single column.
2. Read access to the `MCPAccess` GI is restricted to the users who should have AI access. Assigning it only to a marker `MCP Access` role is the recommended way, but any mechanism that controls OData read access to the GI works.
3. The GI is enabled for **OData** exposure.
4. During login, the server queries the GI via OData: `GET /t/{tenant}/api/odata/gi/MCPAccess?$top=1`
5. If the response is **200**, the user can read the GI and may proceed.
6. If the response is **403**, the user has no access and sees an access denied page directing them to contact their Acumatica administrator.

This approach avoids exposing user/role membership data -- the GI content itself is never used, and the server issues no query against the User/Role tables (which are not available over the API on SaaS instances anyway). Because the check is purely GI-readability, you are free to gate the GI with whatever access-control mechanism your security team already uses.

The canary GI name defaults to `MCPAccess` and is configurable via the `ACUMATICA_CANARY_GI` environment variable.

If the canary GI query returns 404 or a 5xx error (rather than 200 or 403), the server treats it as a **misconfiguration** -- not a permission denial. The user sees a "Configuration Error" page pointing at the likely cause (missing GI, wrong tenant, unreachable instance, OData not enabled on the GI). The event is logged as `login_denied` with `reason: access_check_misconfigured` so an admin sees why. Previously all non-200 responses looked identical to "user has no access", which hid real outages behind an access-denied screen.

**Acumatica setup required:**
- **Generic Inquiry:** Create `MCPAccess` in Acumatica (SM208000) with any trivial query. Enable **Expose via OData**.
- **Restrict who can read it (recommended: a marker role):** Create `MCP Access` in Acumatica (SM201005) with no screen permissions, assign the `MCPAccess` GI only to that role, and assign the role to each user who should have AI assistant access.

#### Consent Interstitial

Users who pass the access gate are shown a consent page before the MCP session activates. The page explains that:

- Which host, and which app by its own unverified name, will receive the access
- Acumatica data will be sent to an external AI model for processing
- All data access is logged for audit purposes
- Sensitive fields are automatically redacted
- AI responses should be verified directly in Acumatica

The user must click "I Understand -- Continue" to proceed. Consent acknowledgment is logged as an audit event.

### Data Protection

- **Read-only** -- All 38 entity tools are read-only `GET` requests. No data is created, modified, or deleted.
- **Per-user isolation** -- Each user's token is stored separately. Users cannot access other users' tokens.
- **No credential storage** -- The server never stores passwords. Only OAuth tokens (access + refresh) are stored.
- **Token encryption** -- Refresh tokens and pending logins are encrypted with `COOKIE_ENCRYPTION_KEY` before being stored. Acumatica access tokens are stored readable and last about an hour, so the data folder and its backups must be kept private
- **Sensitive field redaction** -- Tool responses are automatically scanned for sensitive field names before data is returned to the AI model. See Sensitive Field Redaction below.

### Sensitive Field Redaction

The `redactFields()` utility (`src/lib/redact.ts`) recursively walks every Acumatica API response and replaces values of fields whose names match sensitive patterns with `[REDACTED]`.

**Built-in patterns** (case-insensitive, matched as substrings of field names):
`SSN`, `SocialSecurity`, `TaxRegistrationID`, `TaxID`, `BankAccount`, `RoutingNumber`, `IBAN`, `SWIFT`, `CreditCard`, `CardNumber`, `Password`, `Secret`, `Salary`, `PayRate`, `HourlyRate`, `AnnualRate`, `BirthDate`, `DateOfBirth`, `DOB`

**Configuration:**
- `REDACT_PATTERNS` (env var) -- comma-separated additional field name patterns to redact (e.g., `CustomSSN,EmployeeNotes`)
- `REDACT_SKIP` (env var) -- comma-separated field name patterns to whitelist from redaction (e.g., `BirthDate`)

When fields are redacted, a structured log entry is emitted with the tool name, username, and list of redacted field paths.

### OData `$filter` Pass-Through

The list/query tools (`acumatica_list_entities`, `acumatica_run_inquiry`) accept a `filterExpression` parameter that is passed to Acumatica **verbatim** as `$filter=...`. The server does not parse, rewrite, or sanitize the expression. This is intentional and safe because:

1. **Record access is governed by the per-user Acumatica role**, not by this server. Whatever a filter can find, the user could already find via the same API or the Acumatica UI.
2. **Entity exposure is denylisted** (`src/tools/entity-list.ts`). The generic lister refuses a fixed set of auth/credential entities (`User`, `UserRole`, etc.) regardless of filter.
3. **Nested `$expand` paths are rejected**. A caller cannot traverse more than one navigation-property level, so sensitive sub-records are not reachable via a cleverly chained filter.
4. **Sensitive fields are redacted on the way out** (see previous section), so even a successful filter cannot return SSNs, bank accounts, salary, etc.

One consequence operators should be aware of: a filter can be used as a blind-enumeration oracle for data the user is already permitted to read (e.g. `substringof('needle', SomeField)` to probe values). This is within the user's role and is logged via `tool_invocation` with the filter expression captured for audit. If that exposure is unacceptable for a particular deployment, disable the lister and use only the per-entity `acumatica_get_*` tools.

### Audit Logging

All tool invocations and security events are logged as structured JSON, both to standard output (`docker compose logs app`) and to a daily file in `data/logs/`. Each entry is written before the call returns. The log types emitted:

| Log Type | Events | Key Fields |
|----------|--------|------------|
| `tool_invocation` | Every MCP tool call | tool, username, endpoint, status, duration |
| `acumatica_http_call` | Every HTTP roundtrip to Acumatica (one tool call may emit several) | tool, username, endpoint, statusCode, duration |
| `auth_event` | `login_success`, `login_denied`, `consent_accepted` | eventType, username, reason (if denied) |
| `field_redaction` | When sensitive fields are redacted from a response | tool, username, redactedFields, redactedCount |
| `rate_limit_hit` | When a per-user rate limit rejects a request | tool, username, limit, limitValue, retryAfterSeconds, waitedMs |
| `tool_error` | When a tool call fails | tool, error |
| `admin_action` | Admin logins (also failed), setting changes, session revocation, authenticated checks | action, ip, setting, oldValue, newValue |
| `write_mutation` | Every write attempt, including dry-run previews | tool, username, entity, recordKey, fields, dryRun |

### Rate Limiting

Multiple safeguards protect the Acumatica instance. All are runtime-configurable from the admin console (`/docs/admin/settings`) — changes apply to the next request.

| Limit | Default | Scope | Setting |
|-------|---------|-------|---------|
| Concurrent requests | 3 | Per user | Max Concurrent Requests Per User |
| Requests per minute | 40 | Per user | Max Requests Per Minute Per User |
| Concurrency queue wait | 2000 ms | Per request | Concurrency Queue Wait (ms) |
| Max records per query (`$top`) | 1000 | Per request | Max Records Per Query |

The unit counted is an **HTTP call to Acumatica**, not a tool invocation — one tool call can make several (e.g. a retry after a 401, or a `$metadata` fetch).

The per-minute count is stored in the database, so a client can't reset it by reconnecting.

**Bounded wait instead of instant rejection.** A model firing several tool calls at once is the normal case, not abuse, and a typical Acumatica round-trip finishes well under a second. So a request that finds every slot busy waits up to `queueWaitMs` (default 2 s, polled every 50 ms) for one to free before being rejected. Set the wait to `0` to restore the pre-0.41.0 reject-immediately behavior.

**Ordering guarantee.** A slot is claimed *before* the per-minute bucket is read, so a request turned away on concurrency never spends a per-minute token. A call that reaches Acumatica and then fails (a 500, a network error) *does* spend its token — throttling retry storms is exactly what the cap is for.

#### What the model sees when a limit is hit

Rather than a bare error string — which a model tends to answer by retrying instantly, rewording the request, or trying a different tool — the tool returns a structured envelope, the same pattern as the truncation envelope above:

```json
{
  "error": "rate_limited",
  "limit": "per_minute",
  "limitValue": 40,
  "retryAfterSeconds": 23,
  "cause": "This MCP server caps each user at 40 Acumatica requests per minute to protect the Acumatica instance. This is a guardrail in the MCP server — Acumatica was not contacted, nothing was queried, and there is no problem with the ERP, the network, or your request.",
  "actionRequired": "Wait 23 second(s), then retry the SAME request unchanged. Do not retry immediately. Do not reword the request, narrow the filter, or substitute a different tool — the cap is on request volume per user, not on this request. If this interrupted a multi-step task, tell the user you hit the per-minute cap and ask whether to continue after the pause rather than silently retrying in a loop."
}
```

`retryAfterSeconds` is exact for the per-minute limit: bucket keys are per calendar minute, so the wait is the time to the next minute boundary and never exceeds 60 s.

Every rejection is also logged as its own `rate_limit_hit` event (username, tool, which cap, its configured value, `retryAfterSeconds`, and `waitedMs` for concurrency) and kept in the audit log, so throttling is visible in the admin log viewer separately from genuine Acumatica failures — which is the data you need to tell "the caps are too tight" from "one client is looping."

#### Limits on anonymous callers

`src/app.ts` applies these before the OAuth library or any handler runs:

| Limit | Value |
|-------|-------|
| Requests to the login endpoints, per address | 300 per minute |
| Client registrations, per address | 60 per hour |
| Request body | 16 KB, or 4 MB on `/mcp`, where it is read only after the token check |
| Client metadata fetch | 5 s for DNS, 10 s in total, 6 KB |
| Form fields | 50 |

Paths that start with `//` or contain `%` get a 404, so no encoded path can skip a limit. An IPv6 /64 network counts as one address. Login attempts that fail the state check go to the server output only, not to the audit log.

### Pagination Refusal Semantics

The list/query tools (`acumatica_list_entities`, `acumatica_run_inquiry`, `acumatica_list_generic_inquiries`) do not support pagination. When a response hits the `ACUMATICA_MAX_RECORDS` cap, the tool returns a structured envelope instead of a bare array:

```json
{
  "results": [...],
  "truncated": true,
  "recordsReturned": 1000,
  "recordLimit": 1000,
  "paginationSupported": false,
  "actionRequired": "Results were truncated at 1000 records and this tool does NOT support pagination. Do NOT call this tool again... Instead, stop and ask the user to narrow their request by providing a more specific filterExpression..."
}
```

This turns the "don't paginate" rule into a semantic contract the model can read and act on — it is instructed to surface a clarifying request to the user rather than issue more tool calls. No server-side cooldown is enforced; the contract is the mechanism.

### Admin Console

A web-based admin interface at `/docs/admin` for managing the MCP server.

- **Authentication:** `ADMIN_SECRET` in `.env`; without it the console is off. Signed session cookie (24h expiry). Five wrong passwords lock out an IP address for 15 minutes.
- **Settings page** (`/docs/admin/settings`): View and edit runtime config (redaction patterns, max records). Stored values take precedence over environment variables and apply to the next request.
- **Log viewer** (`/docs/admin/logs`): Browse the audit log. Filter by date range, log type, username, and tool name. Expandable rows show full JSON payload.

### Log Retention

Audit logs are kept forever by default. Set `AUDIT_LOG_RETENTION_DAYS` to delete older daily files.

### Runtime Config

`getConfig(store, key, envFallback)` reads the stored setting (`config:` prefix) first, then the environment variable. Settings are read on every MCP request.

---

## Acumatica Session & License Model

Acumatica's license enforces **two independent limits** on API usage. Both are shared across *every* API integration on the instance (eCommerce connectors, Velixo, StarShip, Celigo, etc.) — the MCP server is one more consumer of the same pool, not an isolated one.

| Limit | What it caps | Exceeded → |
|-------|--------------|-----------|
| **Max Web Services API Users** | Concurrent server-side *sessions* (logins) | New sign-in rejected — HTTP 429 |
| **Concurrent Web Services API Requests** + requests/minute | In-flight request *throughput* | Requests queued, then delayed; declined only if the queue exceeds 20 or a request waits > 10 min |

The actual numbers are license-tier-based — check the instance's **License Monitoring Console** and the *Number of Web Services API Users* / *Number of Concurrent Web Services API Requests* boxes on the license screen.

### The `api` scope is load-bearing

`/authorize` requests the plain **`api`** scope (`src/auth/acumatica-auth-handler.ts`), **not** `api:concurrent_access`. This is a hard requirement, not an incidental choice:

- **Under `api`:** Acumatica treats each access token as a **single** server-side session and **closes it automatically when the access token expires** (~1 hour). Explicit sign-out is not required.
- **Under `api:concurrent_access`:** every request that doesn't replay the `ASP.NET_SessionId` cookie is counted as a *new* session, so a stateless client exhausts the API-user seats in seconds unless it maintains a cookie jar and calls `/entity/auth/logout` for each one.

`AcumaticaClient.doFetch()` (`src/lib/acumatica-client.ts`) is deliberately stateless — it sends only the `Authorization: Bearer` header, never captures or replays the session cookie, and never calls logout. That is safe **only** because of the `api` scope. Switching the scope without also rewriting the client to manage cookies + logout would be a license bomb.

### When a seat is released

A seat is bound to the access token and freed when that token expires — **default 1 hour** (`expires_in: 3600`). The server relies on this auto-close rather than proactive logout: it can't cheaply log out a session whose cookie it never captured, and an interactive MCP session has no natural "done" boundary — per-call logout would churn sessions for no benefit.

Consequences:

- **Concurrent seats consumed ≈ distinct users active within any rolling ~1-hour window** — *not* per request, and *not* all-time enrolled users. An idle user's seat is reclaimed within ~1 hour of their last token issuance.
- **Token refresh** (the access token rotates roughly hourly, serialized per user by `LocalTokenManager`) issues a *new* access token and therefore a new session; the prior token's session auto-closes at its own expiry, so a user may briefly hold two seats around the refresh boundary.
- A separate **UI idle-session timeout** (default 60 min; configurable on the Security Preferences form in 2023 R1+, via `web.config` or a SaaS support ticket otherwise) also exists, but for `api`-scope OAuth the **access-token lifetime is the governing clock**.

### Throughput vs. the per-user rate limiter

The per-user rate limiter (see **Rate Limiting** above) caps each user at **3 concurrent / 40-per-minute by default** — it is *not* aware of the instance-wide ceiling, and raising the caps from the admin console raises the aggregate load correspondingly. Several simultaneously-active users aggregate past a small-tier throttle (e.g. 6 concurrent / 50-per-minute); Acumatica then queues and delays (rarely declines), which surfaces to the model as the `429` "rate limit exceeded" friendly error. If `429`s show up in the audit log, the gap to close is a counter shared by all users, so the server backs off *before* Acumatica starts queuing.

---

## Tool Architecture

### Tool Registration

All 51 tools are registered in the `init()` method of `AcumaticaMcpServer`. Each tool has:

1. **Name** -- e.g., `acumatica_get_customer`
2. **Description** -- Human-readable description for the MCP client
3. **Zod schema** -- Parameter validation (MUST use simple types only)
4. **Handler** -- Async function that calls the Acumatica API

Registration goes through a thin wrapper (`this.tool(...)`) that records each `RegisteredTool` by name. At the end of `init()`, `applyToolPolicy()` applies MCP annotations from one central policy (`src/tools/tool-annotations.ts`) — `readOnlyHint: true` by default, `readOnlyHint: false` for the write tools and `acumatica_clear_cache` — and, when write tools are disabled, calls `disable()` on the write tools so they drop out of `tools/list`. It does the same to the three Generic Inquiry tools unless `ACUMATICA_GI_TOOLS` is `"true"`. Microsoft 365 Copilot federated connectors require `readOnlyHint` before enabling a tool; Claude treats annotations as hints. A disabled tool can't be called either, and `runWriter` also checks the kill switch on every call. **Register new tools with `this.tool(...)`, not `this.server.tool(...)`** — a direct registration skips the annotation policy.

### Tool Execution Flow

```
MCP Client sends tool call
       │
       ▼
AcumaticaMcpServer.init() registered handler
       │
       ▼
callTool() wrapper
       │
       ├── Error handling + field redaction
       │
       ▼
Tool handler (e.g., handleGetCustomer)
       │
       ▼
AcumaticaClient.get()
       │
       ├── withRateLimit() check
       ├── getAcumaticaTokenForUser() from store
       ├── fetch() to Acumatica API
       ├── Retry on 401
       ├── logHttpCall() audit log
       └── Return JSON
       │
       ▼
unwrapFields() strips {value: X} wrappers
       │
       ▼
MCP response: { content: [{ type: "text", text: JSON }] }
```

### Tool Categories

| Category | Count | Description |
|----------|-------|-------------|
| Utility/Discovery | 6 | Schema discovery, entity listing, generic inquiries, GI discovery, cache management |
| Read-Only Lookups | 38 | Single-record lookups by key across 10 modules |

### Zod Schema Constraint

MCP tool parameter schemas **must** use only simple Zod types:

- `z.string()` -- required string
- `z.string().optional()` -- optional string
- `z.string().default("value")` -- string with default

Complex types (`z.record()`, `z.unknown()`, `z.number()`) cause MCP SDK JSON Schema serialization failures and tools won't appear in client discovery. For numeric parameters, use `z.string()` with `parseInt()` in the handler.

---

## File Structure

```
src/
├── server.ts                      # Entry point: settings, storage, HTTP server, shutdown
├── app.ts                         # Request → Response: host check, OAuthProvider, /mcp
├── server-config.ts               # Reads and checks environment variables
├── mcp-server.ts                  # AcumaticaMcpServer: tool registration, callTool
├── admin/
│   └── admin-handler.ts           # Admin console: auth, settings, log viewer, preflight
├── auth/
│   ├── acumatica-auth-handler.ts  # Hono app: OAuth flow, access gate, health, landing
│   └── acumatica-oauth.ts         # Token getter shim (→ AppEnv.tokenProvider) + refresh helper
├── docs/
│   └── docs-handler.ts            # Hono sub-app: renders markdown docs, mounts admin
├── lib/
│   ├── acumatica-client.ts        # HTTP client, unwrapFields()
│   ├── acumatica-target.ts        # Host/tenant guard; acumaticaFetch() for every Acumatica request
│   ├── odata-filter.ts            # normalizeODataFilter()
│   ├── gi-registry.ts             # GI gate + curated-schema assembly (pure leaf)
│   ├── gi-registry-build.ts       # getGiRegistry() — lazy registry build + cache
│   ├── gi-rows.ts                 # cleanGiRow/cleanGiRows
│   ├── complex-entities.ts        # complex-entity list + getFilterErrorKind()
│   ├── config.ts                  # Stored runtime config (via IKeyValueStore)
│   ├── kv-store.ts                # IKeyValueStore interface
│   ├── token-provider.ts          # ITokenProvider / ITokenManager interfaces
│   ├── metadata-cache.ts          # Metadata cache (via IKeyValueStore)
│   ├── blob-store.ts / index-store.ts / schema-search.ts  # schema-knowledge index access
│   ├── rate-limiter.ts            # Concurrent + per-minute rate limits (configurable)
│   ├── preflight.ts               # Config diagnostics (admin page + /callback mapping)
│   ├── audit-log.ts               # IAuditLog interface
│   ├── logger.ts                  # Structured JSON audit logging
│   └── redact.ts                  # Pattern-based sensitive-field redaction
├── platform/
│   ├── sqlite-store.ts            # IKeyValueStore over node:sqlite; storage for OAuthProvider
│   ├── file-audit-log.ts          # IAuditLog as daily NDJSON files
│   ├── file-blob-store.ts         # IBlobStore over data/index
│   ├── local-token-manager.ts     # One Acumatica token refresh at a time per user
│   ├── guarded-fetch.ts           # Public-addresses-only fetch for client metadata
│   └── workers-runtime.ts         # Stand-in for `cloudflare:workers`
├── tools/                         # Registry-driven getters + utility + schema-knowledge handlers
│   ├── getter-registry.ts         # 38 per-entity acumatica_get_* tools as data + runGetter
│   ├── getter-errors.ts           # endpointAware404Message()
│   ├── entity-list.ts             # acumatica_list_entities
│   ├── entity-schema.ts           # acumatica_describe_entity
│   ├── generic-inquiries.ts       # acumatica_run_inquiry
│   ├── generic-inquiry-discovery.ts # acumatica_list_generic_inquiries, _describe_inquiry
│   ├── clear-cache.ts             # acumatica_clear_cache
│   ├── clear-cache-match.ts       # matchesClearTarget() — bulk-clear key matching (leaf)
│   ├── schema-discovery.ts        # acumatica_search_schema, _get_schema_entity, _list_schema_entities
│   └── gi-explain.ts              # acumatica_explain_gi_xml
└── types/
    └── acumatica.ts               # TypeScript types, AppEnv, Env, AuthProps
docs/                              # Markdown docs served at /docs (tool-reference, example-prompts,
                                   # odata-filtering, generic-inquiries, schema-discovery,
                                   # self-hosting-guide, upgrading-acumatica, architecture — this file)
```

---

## Deployment

| Component | Provided by |
|-----------|---------|
| Compute | One Node.js container (`Dockerfile`, `compose.yaml`) |
| TLS | Caddy container (`Caddyfile`), automatic certificates |
| Storage | `./data` on the host |
| Settings and secrets | `.env` |

See the [Deployment Guide](self-hosting-guide.md).

---

## Platform Boundary

Tool handlers and `src/lib/` receive an `AppEnv`: the Acumatica settings plus `IKeyValueStore`, `IBlobStore` and `ITokenProvider`. They never see the database, files or OAuth provider directly. The login flow and admin console receive `Env`, which also has the token manager, audit log and OAuth provider. Both are assembled in `src/app.ts`.

---

## Design Decisions

### Why Acumatica as sole identity provider?

The initial design used Microsoft Entra ID as a separate identity layer, chained to Acumatica OAuth. This was removed because:

1. **Redundant.** Every user must authenticate with Acumatica anyway to get role-based API permissions.
2. **Acumatica supports Entra SSO natively.** If configured, users get the Microsoft login experience through Acumatica's own login page.
3. **Simpler.** One login, one callback, no Entra secrets to manage.

### Why read-only first?

Write operations require careful validation, conflict handling, and business rule enforcement. Starting read-only allows:

1. Safe exploration and analysis without risk of data corruption
2. Building trust with Acumatica admins who may be cautious about AI access
3. Understanding usage patterns before adding write capabilities

### Why one process and SQLite?

Refreshing an Acumatica token must happen once at a time per user. With one process, an in-memory lock is enough, and SQLite on local disk is consistent and simple to back up. The cost is a few seconds of downtime on each update, and no horizontal scaling. More than one process would need a shared lock and database.

### Why unwrapFields()?

Acumatica's contract-based REST API wraps every field value as `{value: X}`. This is verbose and confusing for AI assistants. The `unwrapFields()` utility recursively strips these wrappers, turning `{CustomerName: {value: "Acme Corp"}}` into `{CustomerName: "Acme Corp"}`.
