// SPDX-License-Identifier: Apache-2.0

import { DatabaseSync } from "node:sqlite";
import type { IKeyValueStore } from "../lib/kv-store";

const LIST_PAGE_SIZE = 1000;

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Key-value store in a single SQLite file: tokens, OAuth state, admin
 * sessions, settings, and cached metadata.
 *
 * Every operation is synchronous inside, so a value written here is visible to
 * the next read. Expired rows are never returned, even before purgeExpired()
 * deletes them.
 */
export class SqliteStore implements IKeyValueStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    // FULL: losing the last write to a power cut can lose a rotated refresh
    // token, which signs that user out. secure_delete: overwrite deleted
    // tokens instead of leaving them in free pages.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS kv (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        expires_at INTEGER
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS kv_expires_at ON kv (expires_at) WHERE expires_at IS NOT NULL;
    `);
  }

  async get(key: string): Promise<string | null> {
    const row = this.db
      .prepare("SELECT value FROM kv WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)")
      .get(key, nowSeconds()) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** `expiration` is an absolute time in Unix seconds; `expirationTtl` is relative. */
  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; expiration?: number }
  ): Promise<void> {
    const expiresAt =
      options?.expiration ??
      (options?.expirationTtl !== undefined ? nowSeconds() + options.expirationTtl : null);
    this.db
      .prepare("INSERT OR REPLACE INTO kv (key, value, expires_at) VALUES (?, ?, ?)")
      .run(key, value, expiresAt);
  }

  async delete(key: string): Promise<void> {
    this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
  }

  /** The cursor is the last key returned, so deleting while paging skips nothing. */
  async list(options: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }> {
    const prefix = options.prefix ?? "";
    const limit = Math.min(Math.max(1, options.limit ?? LIST_PAGE_SIZE), LIST_PAGE_SIZE);
    // substr() rather than LIKE: `_` and `%` are wildcards in LIKE, and most
    // of our prefixes contain an underscore.
    const rows = this.db
      .prepare(
        `SELECT key AS name FROM kv
         WHERE key >= ? AND key > ? AND substr(key, 1, length(?)) = ?
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY key LIMIT ?`
      )
      .all(prefix, options.cursor ?? "", prefix, prefix, nowSeconds(), limit + 1) as Array<{ name: string }>;
    const keys = rows.slice(0, limit).map((r) => ({ name: r.name }));
    if (rows.length <= limit) return { keys, list_complete: true };
    return { keys, list_complete: false, cursor: keys[keys.length - 1].name };
  }

  removeExpiry(key: string): void {
    this.db
      .prepare("UPDATE kv SET expires_at = NULL WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)")
      .run(key, nowSeconds());
  }

  purgeExpired(): number {
    return Number(this.db.prepare("DELETE FROM kv WHERE expires_at <= ?").run(nowSeconds()).changes);
  }

  /** Throws if the database can't be read. Used by the health check. */
  ping(): void {
    this.db.prepare("SELECT 1 FROM kv LIMIT 1").get();
  }

  close(): void {
    this.db.close();
  }
}

/** How long a registered client is kept if nobody completes a login with it. */
const UNUSED_CLIENT_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * The part of the KV binding API that @cloudflare/workers-oauth-provider uses
 * (`env.OAUTH_KV`), on top of SqliteStore. Its key prefixes (`client:`,
 * `grant:`, `token:`) don't overlap with the application's.
 */
export class OAuthKv {
  private readonly store: SqliteStore;

  constructor(store: SqliteStore) {
    this.store = store;
  }

  async get(key: string, type?: string | { type?: string }): Promise<unknown> {
    const raw = await this.store.get(key);
    if (raw === null) return null;
    return (typeof type === "string" ? type : type?.type) === "json" ? JSON.parse(raw) : raw;
  }

  put(key: string, value: string, options?: { expirationTtl?: number; expiration?: number }): Promise<void> {
    // Anyone can register a client, so don't store unused ones for good.
    const expiry = key.startsWith("client:") && !options ? { expirationTtl: UNUSED_CLIENT_TTL_SECONDS } : options;
    return this.store.put(key, value, expiry);
  }

  /** Stop a client from expiring, once a user has logged in with it. */
  keepClient(clientId: string): void {
    this.store.removeExpiry(`client:${clientId}`);
  }

  delete(key: string): Promise<void> {
    return this.store.delete(key);
  }

  list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
    return this.store.list(options);
  }
}
