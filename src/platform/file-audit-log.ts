// SPDX-License-Identifier: Apache-2.0

import { appendFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { AuditEntry, AuditQuery, AuditQueryResult, IAuditLog } from "../lib/audit-log";

const FILE_NAME = /^(\d{4}-\d{2}-\d{2})\.ndjson$/;
const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 10;
const PROBE_BYTES = 16 * 1024;

/** One NDJSON file per UTC day: `<dir>/YYYY-MM-DD.ndjson`. */
export class FileAuditLog implements IAuditLog {
  private readonly dir: string;
  /** Starts as true: a restart must not hide a disk that is still full. */
  private writeFailed = true;
  private lastFile?: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private todaysFile(): string {
    return join(this.dir, `${new Date().toISOString().slice(0, 10)}.ndjson`);
  }

  /** After a failure this tries a real write, so it recovers without waiting for an entry. */
  isWritable(): boolean {
    if (!this.writeFailed) return true;
    const probe = join(this.dir, ".write-test");
    try {
      // Bigger than a disk block: a full disk can still take a few more bytes.
      writeFileSync(probe, Buffer.alloc(PROBE_BYTES));
      appendFileSync(this.todaysFile(), "\n");
      this.writeFailed = false;
    } catch {
      // still failing
    } finally {
      rmSync(probe, { force: true });
    }
    return !this.writeFailed;
  }

  /**
   * Written before returning, so an entry survives a crash right after the
   * call. A failed write must not fail the user's request: the caller has
   * already sent the same record to stdout.
   */
  append(entry: AuditEntry): void {
    try {
      const file = this.todaysFile();
      // A crash or full disk can leave half a line. End it, or this entry would
      // be glued to it and lost as well. Readers skip empty lines.
      const separator = file === this.lastFile ? "" : "\n";
      appendFileSync(file, separator + JSON.stringify(entry) + "\n");
      this.lastFile = file;
      this.writeFailed = false;
    } catch (err) {
      this.writeFailed = true;
      this.lastFile = undefined;
      console.error(
        JSON.stringify({
          level: "error",
          type: "log_persist_error",
          timestamp: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        })
      );
    }
  }

  async query({ dates, matches, limit, timeBudgetMs }: AuditQuery): Promise<AuditQueryResult> {
    const deadline = Date.now() + timeBudgetMs;
    const entries: AuditEntry[] = [];
    let filesRead = 0;

    for (const day of [...dates].sort().reverse()) {
      if (!FILE_NAME.test(`${day}.ndjson`)) continue;
      let file: FileHandle;
      try {
        file = await open(join(this.dir, `${day}.ndjson`), "r");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      filesRead++;
      try {
        for await (const line of linesFromEnd(file)) {
          let entry: AuditEntry;
          try {
            entry = JSON.parse(line) as AuditEntry;
          } catch {
            continue; // a line cut short by a crash
          }
          if (matches(entry)) {
            entries.push(entry);
            if (entries.length >= limit) return { entries, filesRead, timedOut: false };
          }
          if (Date.now() > deadline) return { entries, filesRead, timedOut: true };
        }
      } finally {
        await file.close();
      }
    }
    return { entries, filesRead, timedOut: false };
  }

  /** Delete files older than `days`. Zero keeps everything. */
  prune(days: number): number {
    if (days <= 0) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    let deleted = 0;
    for (const name of readdirSync(this.dir)) {
      const day = FILE_NAME.exec(name)?.[1];
      if (day && day < cutoff) {
        unlinkSync(join(this.dir, name));
        deleted++;
      }
    }
    return deleted;
  }
}

/** Yield a file's non-empty lines, last line first. */
async function* linesFromEnd(file: FileHandle): AsyncGenerator<string> {
  let position = (await file.stat()).size;
  let rest: Buffer = Buffer.alloc(0);
  while (position > 0) {
    const size = Math.min(CHUNK_BYTES, position);
    position -= size;
    const chunk = Buffer.alloc(size);
    await file.read(chunk, 0, size, position);
    const data = Buffer.concat([chunk, rest]);
    let end = data.length;
    while (end > 0) {
      const newline = data.lastIndexOf(NEWLINE, end - 1);
      if (newline < 0) break;
      if (newline + 1 < end) yield data.toString("utf8", newline + 1, end);
      end = newline;
    }
    rest = data.subarray(0, end);
  }
  if (rest.length > 0) yield rest.toString("utf8");
}
