// SPDX-License-Identifier: Apache-2.0

// The GI registry decides which inquiries the assistant may use. The server
// runs for weeks, so changes made in Acumatica have to reach a running process.
// Bundled first because src/ uses import paths that Node can't resolve itself.

import { test } from "node:test";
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
const { getGiRegistry } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("the registry picks up changes, retries after failure, and shares one build", async (t) => {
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
    tokenProvider: { getAccessToken: async () => ({ status: "ok", accessToken: "t" }) },
  };
  let exposed: string[] | null = null;
  let builds = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/MCPGIs")) {
      builds++;
      if (!exposed) return new Response("", { status: 403 });
      return Response.json({ value: exposed.map((Name) => ({ Name })) });
    }
    if (url.includes("$metadata")) return new Response("<edmx/>", { headers: { "Content-Type": "application/xml" } });
    return Response.json({ value: [] });
  });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const names = async () => (await getGiRegistry(env, "alice"))?.gis.map((g: any) => g.giName) ?? null;

  assert.equal(await names(), null);
  exposed = ["A"];
  assert.equal(await names(), null, "waits before retrying a failed build");
  t.mock.timers.tick(61_000);
  builds = 0;
  assert.deepEqual(await Promise.all([names(), names(), names()]), [["A"], ["A"], ["A"]]);
  assert.equal(builds, 1);

  exposed = ["B"];
  assert.deepEqual(await names(), ["A"], "reused while fresh");
  t.mock.timers.tick(3_600_000);
  assert.deepEqual(await names(), ["B"], "rebuilt once stale");

  exposed = null;
  t.mock.timers.tick(3_600_000);
  assert.deepEqual(await names(), ["B"], "last good copy survives a failed rebuild");
});
