// SPDX-License-Identifier: Apache-2.0

/**
 * Save a consistent copy of the database while the server is running.
 * Usage: docker compose exec app node backup.mjs
 * Writes <data>/backups/app-<time>.db and keeps the newest 14.
 */

import { mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

const KEEP = 14;

process.umask(0o077);
const dataDir = process.env.DATA_DIR ?? "./data";
const dir = join(dataDir, "backups");
mkdirSync(dir, { recursive: true });

const name = `app-${new Date().toISOString().replace(/[:.]/g, "-")}.db`;
const partial = join(dir, `${name}.partial`);
const db = new DatabaseSync(join(dataDir, "app.db"), { readOnly: true });
await backup(db, partial);
db.close();
renameSync(partial, join(dir, name));
console.log(join(dir, name));

const backups = readdirSync(dir).filter((file) => /^app-.*\.db$/.test(file)).sort();
for (const old of backups.slice(0, -KEEP)) unlinkSync(join(dir, old));
