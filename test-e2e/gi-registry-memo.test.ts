// SPDX-License-Identifier: Apache-2.0

// The GI registry decides which inquiries the assistant may use. The server
// runs for weeks, so changes made in Acumatica have to reach a running process.
// Bundled first because src/ uses import paths that Node can't resolve itself.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/gi-registry-build.ts", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { getGiRegistry, expireGiRegistry } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

/** `exposed`: what the feed returns, or the HTTP status it fails with. */
function setUp(t: TestContext, state: { exposed: string[] | number; builds: number; feedGate?: Promise<void> }) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const values = new Map<string, string>();
  const env = {
    ACUMATICA_URL: "https://erp.example.com",
    ACUMATICA_TENANT: "Test",
    ACUMATICA_ENDPOINT_VERSION: "25.200.001",
    ACUMATICA_MAX_RECORDS: "1000",
    store: {
      get: async (k: string) => values.get(k) ?? null,
      put: async (k: string, v: string) => void values.set(k, v),
      delete: async (k: string) => void values.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
    tokenProvider: { getAccessToken: async (user: string) => ({ status: "ok", accessToken: user }) },
  };
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/MCPGIs")) {
      state.builds++;
      const { exposed } = state;
      await state.feedGate;
      if (typeof exposed === "number") return new Response("", { status: exposed });
      if (new Headers(init?.headers).get("authorization") === "Bearer no-access") return new Response("", { status: 403 });
      return Response.json({ value: exposed.map((Name) => ({ Name })) });
    }
    if (url.includes("$metadata")) return new Response("<edmx/>", { headers: { "Content-Type": "application/xml" } });
    return Response.json({ value: [] });
  });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  return {
    env,
    names: async (user = "alice"): Promise<string[] | null> =>
      (await getGiRegistry(env, user))?.gis.map((g: any) => g.giName) ?? null,
  };
}

test("the registry picks up changes, retries after failure, and shares one build", async (t) => {
  const state = { exposed: 403 as string[] | number, builds: 0 };
  const { env, names } = setUp(t, state);
  await expireGiRegistry(env);

  assert.equal(await names(), null);
  state.exposed = ["A"];
  assert.equal(await names(), null, "waits before retrying a failed build");
  t.mock.timers.tick(61_000);
  state.builds = 0;
  assert.deepEqual(await Promise.all([names(), names(), names()]), [["A"], ["A"], ["A"]]);
  assert.equal(state.builds, 1);

  state.exposed = ["B"];
  assert.deepEqual(await names(), ["A"], "reused while fresh");
  t.mock.timers.tick(3_600_000);
  assert.deepEqual(await names(), ["B"], "rebuilt once stale");

  state.exposed = 403;
  t.mock.timers.tick(3_600_000);
  assert.deepEqual(await names(), ["B"], "last good copy survives a failed rebuild");
});

test("a user without feed access doesn't switch the gate off for others", async (t) => {
  const state = { exposed: ["A"] as string[] | number, builds: 0 };
  const { env, names } = setUp(t, state);
  await expireGiRegistry(env);
  assert.deepEqual(await Promise.all([names("no-access"), names("alice")]), [null, ["A"]]);
  assert.deepEqual(await names("no-access"), ["A"], "uses what the other user built");

  // Any user can clear the cache; the last good copy must survive it.
  await expireGiRegistry(env);
  assert.deepEqual(await names("no-access"), ["A"]);
  state.exposed = ["B"];
  assert.deepEqual(await names("alice"), ["B"], "a clear makes the next build read new data");
});

test("feeds that don't exist are not asked for every minute", async (t) => {
  const state = { exposed: 404 as string[] | number, builds: 0 };
  const { env, names } = setUp(t, state);
  await expireGiRegistry(env);
  for (let minute = 0; minute < 14; minute++) {
    assert.equal(await names(), null);
    t.mock.timers.tick(60_000);
  }
  assert.equal(state.builds, 1);
});

test("a build that was running during a cache clear is not kept", async (t) => {
  let open = () => {};
  const state = {
    exposed: ["A", "Untagged"] as string[] | number,
    builds: 0,
    feedGate: new Promise<void>((resolve) => (open = resolve)) as Promise<void> | undefined,
  };
  const { env, names } = setUp(t, state);
  await expireGiRegistry(env);
  const early = names();
  while (state.builds === 0) await new Promise((resolve) => setImmediate(resolve));
  state.exposed = ["A"];
  await expireGiRegistry(env);
  open();
  state.feedGate = undefined;
  assert.deepEqual(await early, ["A"]);
  assert.deepEqual(await names(), ["A"]);
});
