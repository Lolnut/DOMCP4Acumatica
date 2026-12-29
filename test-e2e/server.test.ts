// SPDX-License-Identifier: Apache-2.0

// Runs the built server (dist/server.mjs) against a fake Acumatica.
// Run with:  npm run test:e2e

import { after, before, test } from "node:test";
import assert from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startFakeAcumatica } from "./fake-acumatica.ts";

const ADMIN_SECRET = "correct horse battery staple";
const REDIRECT = "http://localhost:9999/cb";
const JSON_TYPE = { "Content-Type": "application/json" };

let acumatica: Awaited<ReturnType<typeof startFakeAcumatica>>;
let dataDir: string;
let port: number;
let base: string;
let child: ChildProcess;
let output = "";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServer(): Promise<void> {
  child = spawn(process.execPath, ["dist/server.mjs"], {
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      PORT: String(port),
      PUBLIC_URL: base,
      DATA_DIR: dataDir,
      TRUST_PROXY: "true",
      ACUMATICA_URL: acumatica.url,
      ACUMATICA_TENANT: "Test",
      ACUMATICA_CLIENT_ID: "client-id",
      ACUMATICA_CLIENT_SECRET: "client-secret",
      COOKIE_ENCRYPTION_KEY: "ab".repeat(32),
      ADMIN_SECRET,
    },
  });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Server did not start:\n${output}`);
}

async function stopServer(): Promise<void> {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

before(async () => {
  acumatica = await startFakeAcumatica();
  dataDir = mkdtempSync(join(tmpdir(), "e2e-"));
  port = await freePort();
  base = `http://localhost:${port}`;
  await startServer();
});

after(async () => {
  await stopServer();
  acumatica.close();
  rmSync(dataDir, { recursive: true });
});

// ── Helpers ──────────────────────────────────────────────────────

const noFollow = (url: string, init: RequestInit = {}) => fetch(url, { ...init, redirect: "manual" });

async function register(): Promise<string> {
  const response = await fetch(`${base}/register`, {
    method: "POST",
    headers: JSON_TYPE,
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, challenge = "x"): string {
  return `${base}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "api",
    state: "client-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
  })}`;
}

/** Up to the point where Acumatica sends the browser back. */
async function startLogin(clientId: string, challenge?: string) {
  const response = await noFollow(authorizeUrl(clientId, challenge));
  assert.equal(response.status, 302, await response.text());
  const location = new URL(response.headers.get("location")!);
  return {
    location,
    cookie: response.headers.get("set-cookie")!.split(";")[0],
    callback: `${base}/callback?code=acumatica-code&state=${location.searchParams.get("state")}`,
  };
}

async function tokenRequest(fields: Record<string, string>) {
  const response = await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams(fields) });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

/** The whole login, as a browser and MCP client would do it. */
async function logIn() {
  const clientId = await register();
  const verifier = randomBytes(32).toString("base64url");
  const { callback, cookie } = await startLogin(clientId, createHash("sha256").update(verifier).digest("base64url"));
  const consentRedirect = await noFollow(callback, { headers: { cookie } });
  assert.equal(consentRedirect.status, 302, await consentRedirect.text());
  const consentUrl = new URL(consentRedirect.headers.get("location")!, base);
  const consentPage = await (await fetch(consentUrl)).text();
  const done = await noFollow(`${base}/consent`, {
    method: "POST",
    body: new URLSearchParams({ consent_id: consentUrl.searchParams.get("id")! }),
  });
  const back = new URL(done.headers.get("location")!);
  assert.equal(back.searchParams.get("state"), "client-state");
  const { status, body } = await tokenRequest({
    grant_type: "authorization_code",
    code: back.searchParams.get("code")!,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
  });
  assert.equal(status, 200, JSON.stringify(body));
  return { clientId, accessToken: body.access_token, refreshToken: body.refresh_token, consentPage };
}

function mcp(accessToken: string, method: string, params: unknown = {}): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...JSON_TYPE, Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function mcpResult(response: Response): Promise<any> {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  const message = JSON.parse(data ? data.slice(6) : text);
  assert.ok(message.result, text);
  return message.result;
}

const callTool = async (accessToken: string, name: string, args: unknown): Promise<string> =>
  (await mcpResult(await mcp(accessToken, "tools/call", { name, arguments: args }))).content
    .map((c: { text: string }) => c.text)
    .join("\n");

async function adminLogin(secret: string, ip: string) {
  return noFollow(`${base}/docs/admin/login`, {
    method: "POST",
    headers: { "X-Forwarded-For": ip },
    body: new URLSearchParams({ secret }),
  });
}

async function adminSession() {
  const response = await adminLogin(ADMIN_SECRET, "198.51.100.200");
  assert.equal(response.status, 302);
  const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]);
  const csrf = cookies.find((c) => c.startsWith("mcp_admin_csrf="))!.split("=")[1];
  return { cookie: cookies.join("; "), "X-CSRF-Token": csrf };
}

// ── Login and MCP ────────────────────────────────────────────────

test("discovery metadata uses the public URL and offers both client identification methods", async () => {
  const metadata = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as any;
  assert.equal(metadata.authorization_endpoint, `${base}/authorize`);
  assert.equal(metadata.registration_endpoint, `${base}/register`);
  assert.equal(metadata.client_id_metadata_document_supported, true);
});

test("a user can log in, list tools, and read a record with sensitive fields redacted", async () => {
  const { accessToken, consentPage } = await logIn();
  assert.match(consentPage, /alice &lt;b&gt;/);
  assert.equal(acumatica.state.redirectUris.at(-1), `${base}/callback`);

  const init = await mcpResult(
    await mcp(accessToken, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    })
  );
  assert.equal(init.serverInfo.name, "mcp4acumatica");

  const { tools } = await mcpResult(await mcp(accessToken, "tools/list"));
  // 51 minus the 5 that need an index and the write tool, which is off.
  assert.equal(tools.length, 45);
  assert.ok(tools.every((t: any) => typeof t.annotations?.readOnlyHint === "boolean"));

  const text = await callTool(accessToken, "acumatica_get_customer", { customerID: "C001" });
  assert.match(text, /Acme/);
  assert.doesNotMatch(text, /123-45-6789/);
});

test("refresh tokens and login state are not stored in readable form", async () => {
  await logIn();
  for (const name of readdirSync(dataDir).filter((n) => n.startsWith("app.db"))) {
    assert.doesNotMatch(readFileSync(join(dataDir, name), "latin1"), /refresh-\d/, name);
  }
});

test("MCP tokens can be refreshed", async () => {
  const { clientId, refreshToken } = await logIn();
  const { status, body } = await tokenRequest({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
  });
  assert.equal(status, 200);
  assert.match(await callTool(body.access_token, "acumatica_get_customer", { customerID: "C001" }), /Acme/);
});

test("simultaneous tool calls with an expired Acumatica token cause one refresh", async () => {
  acumatica.state.loginTokenSeconds = 1;
  const { accessToken } = await logIn();
  acumatica.state.loginTokenSeconds = 3600;
  const before = acumatica.state.refreshCount;
  const results = await Promise.all(
    Array.from({ length: 3 }, () => callTool(accessToken, "acumatica_get_customer", { customerID: "C001" }))
  );
  assert.ok(results.every((text) => /Acme/.test(text)), results.join("\n"));
  assert.equal(acumatica.state.refreshCount - before, 1);
});

test("when Acumatica rejects the user's refresh token, their MCP sessions end", async () => {
  acumatica.state.username = "dave";
  acumatica.state.loginTokenSeconds = 1;
  const { accessToken } = await logIn();
  acumatica.state.username = "alice";
  acumatica.state.loginTokenSeconds = 3600;
  acumatica.revokeAllTokens();
  assert.match(await callTool(accessToken, "acumatica_get_customer", { customerID: "C001" }), /session has expired/);
  const next = await mcp(accessToken, "tools/list");
  assert.equal(next.status, 401);
  assert.match(next.headers.get("www-authenticate")!, /resource_metadata/);
});

test("users keep their login across a restart", async () => {
  const { accessToken } = await logIn();
  await stopServer();
  await startServer();
  assert.match(await callTool(accessToken, "acumatica_get_customer", { customerID: "C001" }), /Acme/);
});

test("a backup taken while the server runs contains the stored logins", async () => {
  await logIn();
  const file = execFileSync(process.execPath, ["scripts/backup.mjs"], {
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: "utf8",
  }).trim();
  const db = new DatabaseSync(file, { readOnly: true });
  assert.ok(db.prepare("SELECT 1 FROM kv WHERE key = 'user_token:alice'").get());
  db.close();
});

test("/mcp needs a token, and only answers POST at that exact path", async () => {
  assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
  assert.equal((await mcp("a:b:c", "tools/list")).status, 401);
  const { accessToken } = await logIn();
  const headers = { Authorization: `Bearer ${accessToken}` };
  assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
  assert.equal((await fetch(`${base}/mcp-other`, { method: "POST", headers })).status, 404);
});

test("a user without access to the canary inquiry is turned away", async () => {
  acumatica.state.canaryStatus = 403;
  const { callback, cookie } = await startLogin(await register());
  const response = await noFollow(callback, { headers: { cookie } });
  acumatica.state.canaryStatus = 200;
  assert.equal(response.status, 403);
});

test("a login callback only works in the browser that started it", async () => {
  const { callback, cookie } = await startLogin(await register());
  assert.equal((await noFollow(callback)).status, 400);
  // The mismatch also used up the state.
  assert.equal((await noFollow(callback, { headers: { cookie } })).status, 400);
});

test("users Acumatica can't identify never share a stored token", async () => {
  acumatica.state.userinfoStatus = 404;
  await logIn();
  await logIn();
  acumatica.state.userinfoStatus = 200;
  const users = new Set(
    [...output.matchAll(/"eventType":"login_success","username":"([^"]+)"/g)].map((m) => m[1]).slice(-2)
  );
  assert.equal(users.size, 2);
  assert.ok(!users.has("unknown"));
});

test("client metadata URLs that point inside the network are refused", async () => {
  for (const clientId of ["https://127.0.0.1/client", "https://localhost/client", "https://169.254.169.254/client"]) {
    const response = await noFollow(authorizeUrl(clientId));
    assert.ok(response.status >= 400, clientId);
  }
  assert.match(output, /Refusing to connect to 169\.254\.169\.254/);
  assert.match(output, /Refusing to connect to localhost/);
});

test("write tools: hidden until enabled, preview first, then write", async () => {
  const { accessToken } = await logIn();
  const name = "acumatica_create_or_update_customer";
  const listed = async () =>
    (await mcpResult(await mcp(accessToken, "tools/list"))).tools.some((t: any) => t.name === name);
  assert.equal(await listed(), false);

  const headers = await adminSession();
  const save = (h: Record<string, string>, value: string) =>
    fetch(`${base}/docs/admin/settings/api`, {
      method: "POST",
      headers: { ...h, ...JSON_TYPE },
      body: JSON.stringify({ key: "writes_enabled", value }),
    });
  assert.equal((await save({ cookie: headers.cookie }, "true")).status, 403, "needs the CSRF token");
  assert.equal((await save(headers, "true")).status, 200);
  assert.equal(await listed(), true);

  const payload = JSON.stringify({ CustomerName: "New" });
  assert.match(await callTool(accessToken, name, { payload }), /dryRun/);
  assert.equal(acumatica.state.puts.length, 0);
  assert.match(await callTool(accessToken, name, { payload, confirm: "true" }), /C001/);
  assert.deepEqual(acumatica.state.puts, [{ CustomerName: { value: "New" } }]);
  await save(headers, "false");
});

// ── HTTP edge ────────────────────────────────────────────────────

test("requests for another host are refused", async () => {
  const status = await new Promise((resolve, reject) => {
    httpRequest({ port, host: "localhost", path: "/authorize", headers: { Host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on("error", reject)
      .end();
  });
  assert.equal(status, 421);
});

test("an oversized body is refused", async () => {
  const response = await fetch(`${base}/register`, { method: "POST", body: "x".repeat(5 * 1024 * 1024) });
  assert.equal(response.status, 413);
});

test("client registration is limited per address, using only the proxy's address", async () => {
  const attempt = (forwarded: string) =>
    fetch(`${base}/register`, {
      method: "POST",
      headers: { ...JSON_TYPE, "X-Forwarded-For": forwarded },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    }).then((r) => r.status);
  const statuses: number[] = [];
  for (let i = 0; i < 61; i++) statuses.push(await attempt(`10.9.9.${i}, 203.0.113.50`));
  assert.ok(statuses.slice(0, 60).every((s) => s === 201));
  assert.equal(statuses[60], 429);
  assert.equal(await attempt("203.0.113.51"), 201);
});

// ── Admin console and docs ───────────────────────────────────────

test("admin login locks out one address, and forged headers don't get around it", async () => {
  const attempts = await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      noFollow(`${base}/docs/admin/login`, {
        method: "POST",
        headers: {
          "X-Forwarded-For": `10.0.0.${n}, 203.0.113.7`,
          "CF-Connecting-IP": `10.0.0.${n}`,
          "X-MCP-Client-IP": `10.0.0.${n}`,
        },
        body: new URLSearchParams({ secret: "wrong" }),
      })
    )
  );
  assert.ok(attempts.every((r) => r.status === 401));
  assert.equal((await adminLogin(ADMIN_SECRET, "203.0.113.7")).status, 429);
  assert.equal((await adminLogin(ADMIN_SECRET, "203.0.113.8")).status, 302);
});

test("the admin console needs a login and shows the audit trail", async () => {
  assert.equal((await noFollow(`${base}/docs/admin/logs/api`)).status, 302);
  const { accessToken } = await logIn();
  await callTool(accessToken, "acumatica_list_entities", {
    entityName: "Customer",
    filterExpression: "TaxID eq '123-45-6789'",
  });

  const headers = await adminSession();
  const logs = async (query: string) =>
    (await (await fetch(`${base}/docs/admin/logs/api?${query}`, { headers })).json()) as any;
  for (const type of ["tool_invocation", "acumatica_http_call", "auth_event", "field_redaction", "write_mutation"]) {
    const { logs: entries } = await logs(`type=${type}`);
    assert.ok(entries.length > 0, type);
    assert.ok(entries.every((e: any) => e.type === type));
  }
  const everything = await logs("pageSize=200");
  assert.doesNotMatch(JSON.stringify(everything), /123-45-6789|access-\d|refresh-\d/);

  const first = await logs("pageSize=1&page=0");
  const second = await logs("pageSize=1&page=1");
  assert.equal(first.hasMore, true);
  assert.notDeepEqual(first.logs, second.logs);

  for (const page of ["settings", "preflight", "logs", "gi-alignment"]) {
    assert.equal((await fetch(`${base}/docs/admin/${page}`, { headers })).status, 200, page);
  }
  const preflight = (await (await fetch(`${base}/docs/admin/preflight/api`, { headers })).json()) as any;
  assert.ok(preflight.checks.length > 5);
  const authed = await fetch(`${base}/docs/admin/preflight/authed-checks`, {
    method: "POST",
    headers: { ...headers, ...JSON_TYPE },
    body: JSON.stringify({ username: "alice" }),
  });
  assert.equal(((await authed.json()) as any).ok, true);
});

test("the docs site renders", async () => {
  const response = await fetch(`${base}/docs`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<h1>MCP4Acumatica<\/h1>/);
  assert.equal((await fetch(`${base}/docs/self-hosting-guide`)).status, 200);
});
