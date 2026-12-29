// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OAuthKv, SqliteStore } from "../src/platform/sqlite-store.ts";

const past = () => Math.floor(Date.now() / 1000) - 1;

test("values survive closing and reopening the database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  try {
    const first = new SqliteStore(join(dir, "app.db"));
    await first.put("a", "1");
    first.close();
    const second = new SqliteStore(join(dir, "app.db"));
    assert.equal(await second.get("a"), "1");
    second.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("put overwrites the value and its expiry; delete removes it", async () => {
  const store = new SqliteStore(":memory:");
  await store.put("a", "old", { expiration: past() });
  assert.equal(await store.get("a"), null);
  await store.put("a", "new");
  assert.equal(await store.get("a"), "new");
  await store.delete("a");
  assert.equal(await store.get("a"), null);
});

test("expired rows are never returned or listed, and purgeExpired deletes only them", async () => {
  const store = new SqliteStore(":memory:");
  await store.put("k:expired", "x", { expiration: past() });
  await store.put("k:later", "x", { expirationTtl: 60 });
  await store.put("k:forever", "x");
  assert.equal(await store.get("k:expired"), null);
  assert.deepEqual((await store.list({ prefix: "k:" })).keys, [{ name: "k:forever" }, { name: "k:later" }]);
  assert.equal(store.purgeExpired(), 1);
  assert.equal(await store.get("k:later"), "x");
});

test("list matches the prefix literally: _ and % are not wildcards, case matters", async () => {
  const store = new SqliteStore(":memory:");
  for (const key of ["user_token:a", "userXtoken:a", "USER_TOKEN:a", "%", "user_token"]) await store.put(key, "x");
  assert.deepEqual((await store.list({ prefix: "user_token:" })).keys, [{ name: "user_token:a" }]);
  assert.deepEqual((await store.list({ prefix: "%" })).keys, [{ name: "%" }]);
});

test("list pages through everything once, even when rows are deleted between pages", async () => {
  const store = new SqliteStore(":memory:");
  for (let i = 0; i < 25; i++) await store.put(`s:${String(i).padStart(2, "0")}`, "x");
  await store.put("t:other", "x");
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ prefix: "s:", cursor, limit: 10 });
    for (const { name } of page.keys) {
      seen.push(name);
      await store.delete(name);
    }
    cursor = page.cursor;
    assert.equal(page.list_complete, cursor === undefined);
  } while (cursor);
  assert.equal(new Set(seen).size, 25);
  assert.equal(seen.length, 25);
});

test("OAuthKv parses JSON when asked, in both call styles", async () => {
  const kv = new OAuthKv(new SqliteStore(":memory:"));
  await kv.put("a", '{"n":1}');
  assert.deepEqual(await kv.get("a", { type: "json" }), { n: 1 });
  assert.deepEqual(await kv.get("a", "json"), { n: 1 });
  assert.equal(await kv.get("a"), '{"n":1}');
  assert.equal(await kv.get("missing", { type: "json" }), null);
});
