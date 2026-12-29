// SPDX-License-Identifier: Apache-2.0

import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { IBlobStore } from "../lib/blob-store";

/** Read-only blob store over a directory. Holds the schema and docs indexes. */
export class FileBlobStore implements IBlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string | null {
    const path = resolve(this.root, key);
    return path.startsWith(this.root + sep) ? path : null;
  }

  async get(key: string): Promise<string | null> {
    const path = this.pathFor(key);
    if (!path) return null;
    try {
      return await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async has(key: string): Promise<boolean> {
    const path = this.pathFor(key);
    if (!path) return false;
    try {
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  }
}
