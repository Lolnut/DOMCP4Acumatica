// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAuditLog } from "../src/platform/file-audit-log.ts";
import { FileBlobStore } from "../src/platform/file-blob-store.ts";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "files-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const all = { matches: () => true, limit: 1_000_000, timeBudgetMs: 10_000 };

test("audit log: returns newest first, across days and across read chunks", () =>
  withDir(async (dir) => {
    const log = new FileAuditLog(dir);
    // Well over the 64 KB read size, with multi-byte characters on the boundaries.
    const line = (day: number, n: number) => JSON.stringify({ day, n, pad: "é漢".repeat(40) }) + "\n";
    writeFileSync(join(dir, "2026-01-01.ndjson"), Array.from({ length: 1500 }, (_, n) => line(1, n)).join(""));
    writeFileSync(join(dir, "2026-01-02.ndjson"), Array.from({ length: 3 }, (_, n) => line(2, n)).join(""));
    const { entries, filesRead } = await log.query({ dates: ["2026-01-01", "2026-01-02", "2026-01-03"], ...all });
    assert.equal(filesRead, 2);
    assert.equal(entries.length, 1503);
    assert.deepEqual(entries.slice(0, 4).map((e) => [e.day, e.n]), [[2, 2], [2, 1], [2, 0], [1, 1499]]);
    assert.ok(entries.every((e) => e.pad === "é漢".repeat(40)));
    assert.deepEqual(entries.slice(3).map((e) => e.n), Array.from({ length: 1500 }, (_, i) => 1499 - i));
  }));

test("audit log: filters, stops at the limit, and skips a damaged line", () =>
  withDir(async (dir) => {
    const log = new FileAuditLog(dir);
    const today = new Date().toISOString().slice(0, 10);
    for (let n = 0; n < 10; n++) log.append({ n });
    appendFileSync(join(dir, `${today}.ndjson`), '{"n": 1');
    const { entries } = await log.query({ dates: [today], ...all, matches: (e) => (e.n as number) % 2 === 0, limit: 2 });
    assert.deepEqual(entries, [{ n: 8 }, { n: 6 }]);
  }));

test("audit log: an entry after a half-written line is kept, also right after a restart", () =>
  withDir(async (dir) => {
    const today = new Date().toISOString().slice(0, 10);
    new FileAuditLog(dir).append({ n: 1 });
    appendFileSync(join(dir, `${today}.ndjson`), '{"n": 2');
    const log = new FileAuditLog(dir);
    log.append({ n: 3 });
    log.append({ n: 4 });
    assert.deepEqual((await log.query({ dates: [today], ...all })).entries, [{ n: 4 }, { n: 3 }, { n: 1 }]);
  }));

test("audit log: reports failed writes until writing works again", (t) =>
  withDir(async (dir) => {
    t.mock.method(console, "error", () => {});
    const log = new FileAuditLog(join(dir, "logs"));
    rmSync(join(dir, "logs"), { recursive: true });
    log.append({ n: 1 });
    assert.equal(log.isWritable(), false);
    mkdirSync(join(dir, "logs"));
    assert.equal(log.isWritable(), true, "recovers without a new entry");
    log.append({ n: 2 });
    const today = new Date().toISOString().slice(0, 10);
    assert.deepEqual((await log.query({ dates: [today], ...all })).entries, [{ n: 2 }]);
    assert.deepEqual(readdirSync(join(dir, "logs")), [`${today}.ndjson`]);
  }));

test("audit log: ignores dates that are not dates", () =>
  withDir(async (dir) => {
    writeFileSync(join(dir, "secret.ndjson"), '{"n":1}\n');
    mkdirSync(join(dir, "logs"));
    const log = new FileAuditLog(join(dir, "logs"));
    assert.deepEqual((await log.query({ dates: ["../secret"], ...all })).entries, []);
  }));

test("audit log: prune deletes only old day files, and 0 keeps everything", () =>
  withDir(async (dir) => {
    const log = new FileAuditLog(dir);
    for (const name of ["2020-01-01.ndjson", "notes.txt"]) writeFileSync(join(dir, name), "");
    log.append({ n: 1 });
    assert.equal(log.prune(0), 0);
    assert.equal(log.prune(30), 1);
    assert.equal(existsSync(join(dir, "2020-01-01.ndjson")), false);
    assert.equal(existsSync(join(dir, "notes.txt")), true);
    assert.equal(log.prune(1), 0);
  }));

test("blob store: reads nested keys, reports missing ones, and never leaves its folder", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "index", "docs-chunks"), { recursive: true });
    writeFileSync(join(dir, "secret.json"), "secret");
    writeFileSync(join(dir, "index", "docs-chunks", "a-0.json"), "chunk");
    const store = new FileBlobStore(join(dir, "index"));
    assert.equal(await store.get("docs-chunks/a-0.json"), "chunk");
    assert.equal(await store.has("docs-chunks/a-0.json"), true);
    assert.equal(await store.has("docs-chunks"), false);
    assert.equal(await store.get("missing.json"), null);
    assert.equal(await store.get("../secret.json"), null);
    assert.equal(await store.has("../secret.json"), false);
  }));
