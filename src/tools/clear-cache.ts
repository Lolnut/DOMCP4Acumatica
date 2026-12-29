// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

import type { AppEnv } from "../types/acumatica";
import { expireGiRegistry } from "../lib/gi-registry-build";
import { BULK_TARGETS, matchesClearTarget } from "./clear-cache-match";

const CACHE_PREFIX = "cache:";

export async function handleClearCache(
  env: AppEnv,
  target?: string
): Promise<unknown> {
  const kv = env.store;

  // The registry is marked for rebuild instead of deleted (see expireGiRegistry).
  const registryCleared =
    (!target || target === "gi" || target === "gi_registry") && (await expireGiRegistry(env));

  if (target && !BULK_TARGETS.has(target)) {
    if (!target.includes(":")) {
      return {
        cleared: [],
        error:
          `Unknown target '${target}'. Use 'schemas' or 'gi' for bulk clears, ` +
          `or a specific key like 'schema:EntityName' or 'gi_schema:InquiryName'. Omit the argument to clear everything.`,
      };
    }
    // Single specific key: "schema:Customer", "gi_schema:SomeName"
    // GI samples are cached per user, under "gi_schema:SomeName:<user>".
    if (target.startsWith("gi_schema:")) {
      const { keys } = await kv.list({ prefix: `${CACHE_PREFIX}${target}:` });
      await Promise.all(keys.map((key) => kv.delete(key.name)));
    } else {
      await kv.delete(`${CACHE_PREFIX}${target}`);
    }
    return { cleared: [target] };
  }

  // List all cache keys to find what to delete
  const keysToDelete: string[] = [];
  let cursor: string | undefined;

  do {
    const list = await kv.list({ prefix: CACHE_PREFIX, cursor });
    for (const key of list.keys) {
      const shortKey = key.name.slice(CACHE_PREFIX.length);
      if (shortKey !== "gi_registry" && matchesClearTarget(shortKey, target)) {
        keysToDelete.push(key.name);
      }
    }
    cursor = list.list_complete ? undefined : list.cursor;
  } while (cursor);

  await Promise.all(keysToDelete.map((key) => kv.delete(key)));

  const cleared = keysToDelete.map((k) => k.slice(CACHE_PREFIX.length));
  if (registryCleared) cleared.push("gi_registry");

  if (cleared.length === 0) {
    return { cleared: [], note: "No cached entries found matching the target." };
  }

  return { cleared };
}
