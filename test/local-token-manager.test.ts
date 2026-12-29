// SPDX-License-Identifier: Apache-2.0

import { afterEach, test } from "node:test";
import assert from "node:assert";
import { LocalTokenManager } from "../src/platform/local-token-manager.ts";
import { SqliteStore } from "../src/platform/sqlite-store.ts";
import { decryptString, encryptString } from "../src/lib/crypto.ts";

const KEY = "ab".repeat(32);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function setUp() {
  const store = new SqliteStore(":memory:");
  const config = { target: { ACUMATICA_URL: "https://erp.example.com" }, clientId: "id", clientSecret: "secret" };
  return { store, manager: new LocalTokenManager(store, config, KEY) };
}

const token = async (access: string, refresh: string, lifetimeMs: number) => ({
  access_token: access,
  refresh_token: await encryptString(refresh, KEY),
  expires_at: Date.now() + lifetimeMs,
});

/** Rotates like Acumatica: each refresh token works once. */
function rotatingServer(current: string) {
  const state = { calls: 0 };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    state.calls++;
    const presented = (init.body as URLSearchParams).get("refresh_token");
    await new Promise((r) => setTimeout(r, 20));
    if (presented !== current) return Response.json({ error: "invalid_grant" }, { status: 400 });
    current = `r${state.calls}`;
    return Response.json({ access_token: `a${state.calls}`, refresh_token: current, expires_in: 3600 });
  }) as typeof fetch;
  return state;
}

test("a token with life left is returned without contacting Acumatica", async () => {
  const { manager } = setUp();
  const server = rotatingServer("r0");
  await manager.setToken("alice", await token("a0", "r0", 3_600_000));
  assert.deepEqual(await manager.getAccessToken("alice"), { status: "ok", accessToken: "a0" });
  assert.equal(server.calls, 0);
});

test("simultaneous calls share one refresh, and the rotated token is saved encrypted", async () => {
  const { store, manager } = setUp();
  const server = rotatingServer("r0");
  await manager.setToken("alice", await token("a0", "r0", 0));
  const results = await Promise.all(Array.from({ length: 10 }, () => manager.getAccessToken("alice")));
  assert.equal(server.calls, 1);
  assert.ok(results.every((r) => r.status === "ok" && r.accessToken === "a1"));
  const saved = JSON.parse((await store.get("user_token:alice"))!);
  assert.notEqual(saved.refresh_token, "r1");
  assert.equal(await decryptString(saved.refresh_token, KEY), "r1");
});

test("users are refreshed independently", async () => {
  const { manager } = setUp();
  await manager.setToken("alice", await token("a0", "dead", 0));
  await manager.setToken("bob", await token("b0", "r0", 0));
  rotatingServer("r0");
  const [alice, bob] = await Promise.all([manager.getAccessToken("alice"), manager.getAccessToken("bob")]);
  assert.equal(alice.status, "reauth");
  assert.equal(bob.status, "ok");
});

for (const [name, response] of [
  ["succeeds", () => Response.json({ access_token: "stale", refresh_token: "stale", expires_in: 3600 })],
  ["is rejected", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
] as const) {
  test(`a login during a refresh wins when the refresh ${name}`, async () => {
    const { store, manager } = setUp();
    await manager.setToken("alice", await token("a0", "r0", 0));
    globalThis.fetch = (async () => {
      await manager.setToken("alice", await token("from-login", "login-refresh", 3_600_000));
      return response();
    }) as typeof fetch;
    assert.deepEqual(await manager.getAccessToken("alice"), { status: "ok", accessToken: "from-login" });
    assert.equal(JSON.parse((await store.get("user_token:alice"))!).access_token, "from-login");
  });
}

test("an outage is transient and keeps the token; a missing or unreadable one needs a login", async () => {
  const { store, manager } = setUp();
  await manager.setToken("alice", await token("a0", "r0", 0));
  const before = await store.get("user_token:alice");
  globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
  assert.equal((await manager.getAccessToken("alice")).status, "transient");
  assert.equal(await store.get("user_token:alice"), before);

  assert.equal((await manager.getAccessToken("nobody")).status, "reauth");
  await manager.setToken("bob", { access_token: "b", refresh_token: "v1:AAAA:AAAA", expires_at: 0 });
  assert.equal((await manager.getAccessToken("bob")).status, "reauth");
});
