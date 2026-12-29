// SPDX-License-Identifier: Apache-2.0

// Runs the built server (dist/server.mjs) against a fake Acumatica.
// Run with:  npm run test:e2e

import { after, before, test } from "node:test";
import assert from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { Agent, request as httpRequest } from "node:http";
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

async function startServer(settings: Record<string, string> = {}): Promise<void> {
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
      ...settings,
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

async function register(overrides: Record<string, unknown> = {}): Promise<string> {
  const response = await fetch(`${base}/register`, {
    method: "POST",
    headers: JSON_TYPE,
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...overrides }),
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
async function startLogin(clientId: string, challenge?: string, redirectUri = REDIRECT) {
  const url = new URL(authorizeUrl(clientId, challenge));
  url.searchParams.set("redirect_uri", redirectUri);
  const response = await noFollow(url.href);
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

function auditLines(): any[] {
  const dir = join(dataDir, "logs");
  return readdirSync(dir).sort().flatMap((name) =>
    readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  );
}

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
  // 51 minus the 5 that need an index and the write and 3 inquiry tools, which are off.
  assert.equal(tools.length, 42);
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

test("a write's field values are not in the audit log under tool_invocation", async () => {
  const { accessToken } = await logIn();
  const headers = await adminSession();
  const save = (value: string) =>
    fetch(`${base}/docs/admin/settings/api`, {
      method: "POST",
      headers: { ...headers, ...JSON_TYPE },
      body: JSON.stringify({ key: "writes_enabled", value }),
    });
  await save("true");
  await callTool(accessToken, "acumatica_create_or_update_customer", {
    payload: JSON.stringify({ CustomerName: "Quiet Co" }),
  });
  await save("false");
  const invocation = auditLines().filter((e) => e.type === "tool_invocation").at(-1)!;
  assert.deepEqual(invocation.params, { payloadFields: "CustomerName" });
});

test("inquiry tools can't be listed, called or recommended unless turned on", async () => {
  const names = ["acumatica_run_inquiry", "acumatica_list_generic_inquiries", "acumatica_describe_inquiry"];
  const { accessToken } = await logIn();
  const guidance = async () => {
    const { tools } = await mcpResult(await mcp(accessToken, "tools/list"));
    const search = (entityName: string) =>
      callTool(accessToken, "acumatica_list_entities", { entityName, filterExpression: "VendorID eq 'V1'" });
    return {
      listed: names.filter((name) => tools.some((t: any) => t.name === name)),
      texts: [
        tools.find((t: any) => t.name === "acumatica_list_entities").description,
        await search("PurchaseOrder"),
        await search("StockItem"),
      ],
    };
  };

  const off = await guidance();
  assert.deepEqual(off.listed, []);
  assert.match(off.texts[1], /possibleFalseNegative/);
  assert.match(off.texts[2], /filterNotApplicable/);
  for (const text of off.texts) assert.doesNotMatch(text, /inquir/i);
  const call = await mcp(accessToken, "tools/call", {
    name: "acumatica_describe_inquiry",
    arguments: { inquiryName: "Payroll" },
  });
  const refusal = await call.text();
  assert.match(refusal, /disabled/);
  assert.doesNotMatch(refusal, /98765/);

  await stopServer();
  await startServer({ ACUMATICA_GI_TOOLS: "true" });
  const on = await guidance();
  assert.deepEqual(on.listed, names);
  for (const text of on.texts) assert.match(text, /acumatica_run_inquiry/);
  await stopServer();
  await startServer();
});

test("a cached inquiry sample is never shown to a user Acumatica refuses", async () => {
  await stopServer();
  await startServer({ ACUMATICA_GI_TOOLS: "true" });
  const alice = await logIn();
  assert.match(await callTool(alice.accessToken, "acumatica_describe_inquiry", { inquiryName: "Payroll" }), /98765/);
  acumatica.state.username = "bob";
  const bob = await logIn();
  acumatica.state.username = "alice";
  const answer = await callTool(bob.accessToken, "acumatica_describe_inquiry", { inquiryName: "Payroll" });
  assert.doesNotMatch(answer, /98765|Jane/);
  assert.match(answer, /403/);

  const cleared = await callTool(bob.accessToken, "acumatica_clear_cache", { target: "gi_schema:Payroll" });
  assert.match(cleared, /gi_schema:Payroll/);
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM kv WHERE key LIKE 'cache:gi_schema:%'").get()!.n, 0);
  db.close();
  await stopServer();
  await startServer();
});

test("the consent page names who gets access and can't be framed", async () => {
  const redirect = "https://attacker.example/cb";
  const clientId = await register({ redirect_uris: [redirect], client_name: "<b>Claude</b>" });
  const { callback, cookie } = await startLogin(clientId, undefined, redirect);
  const toConsent = await noFollow(callback, { headers: { cookie } });
  const page = await fetch(new URL(toConsent.headers.get("location")!, base));
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /attacker\.example/);
  assert.match(html, /&lt;b&gt;Claude&lt;\/b&gt;/);
});

test("ALLOWED_REDIRECT_HOSTS limits where logins can return to", async () => {
  await stopServer();
  await startServer({ ALLOWED_REDIRECT_HOSTS: "claude.ai,goodapp://" });
  const status = async (redirect: string) => {
    const url = new URL(authorizeUrl(await register({ redirect_uris: [redirect] })));
    url.searchParams.set("redirect_uri", redirect);
    return (await noFollow(url.href)).status;
  };
  assert.equal(await status("https://attacker.example/cb"), 403);
  assert.equal(await status("https://claude.ai.attacker.example/cb"), 403);
  assert.equal(await status("https://claude.ai/api/mcp/auth_callback"), 302);
  assert.equal(await status(REDIRECT), 302);
  assert.equal(await status("http://claude.ai/cb"), 403);
  assert.equal(await status("evilapp://claude.ai/cb"), 403);
  assert.equal(await status("evilapp://localhost/cb"), 403);
  assert.equal(await status("goodapp://cb"), 302);
  await stopServer();
  await startServer();
});

test("registered clients expire unless someone logs in with them", async () => {
  const unused = await register();
  const { clientId: used } = await logIn();
  const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
  const expiry = (id: string) => db.prepare("SELECT expires_at FROM kv WHERE key = ?").get(`client:${id}`)!.expires_at;
  assert.ok((expiry(unused) as number) > Date.now() / 1000);
  assert.equal(expiry(used), null);
  db.close();
});

// Windows ends a process on SIGTERM without telling it, so there is nothing to test there.
test("shutdown saves a token refresh whose client has gone away", { skip: process.platform === "win32" }, async () => {
  acumatica.state.loginTokenSeconds = 1;
  const { accessToken } = await logIn();
  acumatica.state.loginTokenSeconds = 3600;
  acumatica.state.refreshDelayMs = 1500;
  const before = acumatica.state.refreshCount;
  const client = new AbortController();
  const call = fetch(`${base}/mcp`, {
    method: "POST",
    signal: client.signal,
    headers: { ...JSON_TYPE, Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "acumatica_get_customer", arguments: { customerID: "C001" } },
    }),
  }).then((r) => r.text()).catch(() => {});
  while (acumatica.state.refreshCount === before) await new Promise((r) => setTimeout(r, 20));
  client.abort();
  await call;
  await stopServer();
  acumatica.state.refreshDelayMs = 50;
  await startServer();
  assert.match(await callTool(accessToken, "acumatica_get_customer", { customerID: "C001" }), /Acme/);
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

test("a path starting with // can't change the host or skip the registration limit", async () => {
  const raw = (method: string, path: string) =>
    new Promise<number>((resolve, reject) => {
      httpRequest({ port, host: "localhost", method, path, headers: { ...JSON_TYPE } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      }).on("error", reject).end(method === "POST" ? JSON.stringify({ redirect_uris: [REDIRECT] }) : undefined);
    });
  assert.equal(await raw("GET", "//evil.example/.well-known/oauth-authorization-server"), 404);
  assert.equal(await raw("POST", "//localhost/register"), 404);
  assert.equal(await raw("GET", "//"), 404);
});

test("oversized bodies are refused, with or without a declared length", async () => {
  const chunked = () =>
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
  assert.equal((await fetch(`${base}/register`, { method: "POST", body: "x".repeat(20 * 1024) })).status, 413);
  assert.equal(
    (await fetch(`${base}/token`, { method: "POST", body: chunked(), duplex: "half" } as RequestInit)).status,
    413
  );
});

test("a form with thousands of fields can't stall the server", async () => {
  const started = Date.now();
  const response = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "a&".repeat(8000),
  });
  assert.equal(response.status, 400);
  assert.ok(Date.now() - started < 500);
});

test("percent-encoded paths can't skip the login limit", async () => {
  for (const path of ["/%61uthorize", "/%63allback?code=x&state=y", "/%63onsent?id=x", "/%2561uthorize"]) {
    assert.equal((await noFollow(base + path)).status, 404, path);
  }
});

/** Sends the start of a large /mcp request and returns the status, without ever finishing it. */
function unfinishedMcp(authorization?: string): Promise<number | "waiting"> {
  return new Promise((resolve) => {
    const request = httpRequest({
      port, host: "localhost", method: "POST", path: "/mcp",
      headers: { ...JSON_TYPE, "Content-Length": 4_000_000, ...(authorization ? { Authorization: authorization } : {}) },
    });
    const finish = (result: number | "waiting") => {
      clearTimeout(timer);
      resolve(result);
      request.destroy();
    };
    const timer = setTimeout(() => finish("waiting"), 1500);
    request.on("response", (res) => finish(res.statusCode!));
    request.on("error", () => {});
    request.write("x".repeat(1024));
  });
}

test("an /mcp body is read only after the token is checked", async () => {
  const { accessToken } = await logIn();
  const answers = await Promise.all([
    unfinishedMcp(),
    unfinishedMcp("Bearer alice:made:up"),
    unfinishedMcp(`Bearer ${accessToken}`),
  ]);
  assert.deepEqual(answers, [401, 401, "waiting"]);

  const tooLarge = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { ...JSON_TYPE, Authorization: `Bearer ${accessToken}` },
    body: "x".repeat(4 * 1024 * 1024 + 1),
  });
  assert.equal(tooLarge.status, 413);
});

test("a refused /mcp request leaves the connection usable, unless its body never ends", async () => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const post = (path: string, body: string) =>
    new Promise<{ status: number; reused: boolean }>((resolve, reject) => {
      const headers = { ...JSON_TYPE, "Content-Length": body.length };
      const request = httpRequest({ port, host: "localhost", method: "POST", path, agent, headers }, (res) => {
        res.resume().on("end", () => resolve({ status: res.statusCode!, reused: request.reusedSocket }));
      });
      request.on("error", reject).end(body);
    });
  // The library's cut-off is 500 ms after the reply.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 800));
  assert.deepEqual(await post("/mcp", "{}"), { status: 401, reused: false });
  await pause();
  assert.deepEqual(await post("/mcp", "x".repeat(300_000)), { status: 401, reused: true });
  await pause();
  assert.deepEqual(await post("/register", "x".repeat(300_000)), { status: 413, reused: true });
  await pause();
  assert.deepEqual(await post("/mcp", "{}"), { status: 401, reused: true });
  agent.destroy();

  const closed = await new Promise<boolean>((resolve) => {
    const request = httpRequest({ port, host: "localhost", method: "POST", path: "/mcp", headers: { "Content-Length": 4_000_000 } });
    const timer = setTimeout(() => resolve(false), 3000);
    request.on("error", () => {});
    request.on("response", (res) => res.resume());
    request.on("close", () => { clearTimeout(timer); resolve(true); });
    request.write("x");
  });
  assert.equal(closed, true);
});

test("login endpoints are limited per address", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 610; i++) {
    // Addresses in one IPv6 /64 count as one caller.
    const headers = { "X-Forwarded-For": `2001:db8:1:2::${i.toString(16)}` };
    const response = await fetch(`${base}/callback?code=x&state=y`, { headers });
    await response.text();
    statuses.push(response.status);
    if (response.status === 429) break;
  }
  // The window can roll over once while this runs.
  assert.equal(statuses.at(-1), 429);
  assert.ok(statuses.length > 300);
  assert.equal(auditLines().some((e) => e.eventType === "callback_state_mismatch"), false);
});

test("a client ID can't fake a line in the server output", async () => {
  await fetch(`${base}/authorize?client_id=${encodeURIComponent('x\n{"type":"forged"}')}`);
  assert.match(output, /authorize_parse_failed/);
  assert.doesNotMatch(output, /^\{"type":"forged"\}/m);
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

  const actions = (await logs("type=admin_action&pageSize=200")).logs;
  assert.ok(actions.some((e: any) => e.action === "login_failed" && e.ip === "203.0.113.7"));
  assert.ok(actions.some((e: any) => e.action === "login"));
  assert.ok(actions.some((e: any) => e.action === "setting_changed" && e.setting === "writes_enabled" && e.newValue === "true"));

  const today = new Date().toISOString().slice(0, 10);
  const longRange = await logs(`startDate=2020-01-01&endDate=${today}`);
  assert.ok(longRange.logs.length > 0);
  assert.match(longRange.note, /last 31 days/);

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
