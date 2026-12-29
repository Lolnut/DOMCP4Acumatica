// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

import type { AppEnv } from "../types/acumatica";

/**
 * Loader for the schema and docs indexes in `AppEnv.indexStore`. The parsed
 * copy is kept for the life of the process, so replacing an index file needs a
 * restart. Returns `null` when the index is absent.
 */

// Keyed by index name.
const cache = new Map<string, unknown>();

export async function loadIndex<T>(env: AppEnv, name: string): Promise<T | null> {
  if (cache.has(name)) return cache.get(name) as T | null;
  let parsed: T | null = null;
  if (env.indexStore) {
    try {
      const raw = await env.indexStore.get(name);
      if (raw !== null) parsed = JSON.parse(raw) as T;
    } catch {
      parsed = null; // unreadable / malformed index → treat as absent
    }
  }
  // A miss is not cached, so an index added later is picked up.
  if (parsed !== null) cache.set(name, parsed);
  return parsed;
}

/** Cheap existence probe used at startup of each MCP request for conditional tool registration. */
export async function indexExists(env: AppEnv, name: string): Promise<boolean> {
  if (cache.get(name) != null) return true;
  if (!env.indexStore) return false;
  try {
    return await env.indexStore.has(name);
  } catch {
    return false;
  }
}

export const INDEX_KEYS = {
  schema: "schema-index.json",
  dac: "dac-index.json",
  giExamples: "gi-examples-index.json",
  // Docs catalog only — the companion docs-chunks/* part blobs are fetched
  // directly (bounded cache in tools/docs-tools.ts), NOT via loadIndex():
  // its memo never evicts, and caching every part would
  // accumulate the entire ~40 MB documentation corpus in memory.
  docs: "docs-index.json",
} as const;

// The GI registry is deliberately absent from INDEX_KEYS: unlike these
// immutable, offline-built files it's a cached artifact
// (cache:gi_registry) rebuilt lazily on demand from the feed GIs with the
// requesting user's token. Its cache-key constant lives in gi-registry-build.ts
// (REGISTRY_CACHE_KEY); the pure gate logic in gi-registry.ts stays a
// runtime-leaf module (type-only imports) so it's unit-testable under node --test.
