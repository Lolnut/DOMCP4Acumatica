// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

import type { AppEnv } from "../types/acumatica";
import { AcumaticaApiError, AcumaticaClient } from "./acumatica-client";
import { getCached, setCached } from "./metadata-cache";
import { getConfig, parsePositiveIntConfig } from "./config";
import { logError } from "./logger";
import {
  assembleRegistry,
  parseEdmxTypes,
  type GiRegistry,
  type FeedGiRow,
  type FeedFieldRow,
} from "./gi-registry";
import { parseEdmxFunctions, enrichParams, findGiFunction, type FeedParamRow } from "./gi-parameters";
import { loadGiMetadata } from "./gi-metadata";

/**
 * Lazy, on-demand build of the GI registry using the *requesting user's* token
 * (no background service identity — see gi-registry.ts). The registry is global
 * data, so it's built from whoever's token is in hand and cached for everyone.
 *
 * Caching:
 *  - Stored as `cache:gi_registry`, written with a long TTL so the last-good copy
 *    survives well past the freshness window (durable last-good).
 *  - `builtAt` drives freshness: older than REGISTRY_FRESH_SECONDS → rebuild.
 *  - In-process copy: a fresh registry is reused until it goes stale. After a
 *    failed build, that user's next attempt waits; other users can still try,
 *    since they may have access to the feeds.
 *
 * Failure handling (fail-closed once active): a failed rebuild keeps serving the
 * cached last-good registry. Only a genuine absence (never built, or the build
 * fails with no cache) yields null → gate inactive.
 */

const REGISTRY_CACHE_KEY = "gi_registry";
/**
 * Page cap for the feed pulls. The field feed emits one row per output column of
 * every exposed GI — a mature instance runs to several thousand, well past the
 * single-request record cap, and a silently truncated tail costs every GI after
 * it its curated descriptions (positional alignment needs the GI's full column
 * set). This is an internal metadata pull, not a model-facing query, so paging
 * is appropriate here; the anti-pagination policy is about tool responses.
 */
const FEED_MAX_PAGES = 10;
const REGISTRY_FRESH_SECONDS = 3600; // rebuild when older than 1h
const RETRY_SECONDS = 60; // a user's wait after a failed build
const RETRY_NOT_INSTALLED_SECONDS = 900; // the same, when the feed GIs don't exist
const REGISTRY_DURABLE_TTL = 7 * 24 * 3600; // last-good survives 7 days of failed/absent rebuilds

// Feed GI names (the two registry inquiries). Kept here, not in the leaf gate
// module, because only the build path queries them.
const FEED_REGISTRY_GI = "MCPGIs";
const FEED_FIELDS_GI = "MCPGIFields";
// Optional third feed: labels + default values of parameterized GIs' parameters.
// Absent on setups that predate it — the registry then carries parameters from
// $metadata alone (names, types, required-ness), without labels or defaults.
const FEED_PARAMS_GI = "MCPGIParams";

interface ODataValue<T> {
  value: T[];
}

// This process runs for weeks, so none of this may be kept for good: GIs get
// tagged and untagged in Acumatica, and a failed build must be retried.
let latest: GiRegistry | null = null;
let building: Promise<void> | null = null;
/** Username → when they may next attempt a build. */
const retryAt = new Map<string, number>();

/** Goes up at each cache clear, so a build that began earlier isn't stored. */
let generation = 0;

function forgetInProcess(): void {
  generation++;
  latest = null;
  building = null;
  retryAt.clear();
}

/**
 * Make the next getGiRegistry() rebuild. Called by acumatica_clear_cache, which
 * any user can run, so the last-good copy is kept: without it, one failed
 * rebuild would switch the gate off for everyone.
 */
export async function expireGiRegistry(env: AppEnv): Promise<boolean> {
  forgetInProcess();
  const stored = await getCached<GiRegistry>(env.store, REGISTRY_CACHE_KEY);
  if (!stored) return false;
  await setCached(env.store, REGISTRY_CACHE_KEY, { ...stored, stale: true }, REGISTRY_DURABLE_TTL);
  // Again, for a call that loaded the stored copy just before it was marked.
  forgetInProcess();
  return true;
}

function isFresh(reg: GiRegistry): boolean {
  if (reg.stale) return false;
  const built = Date.parse(reg.builtAt);
  if (!Number.isFinite(built)) return false;
  return Date.now() - built < REGISTRY_FRESH_SECONDS * 1000;
}

/**
 * Return the GI registry, building it lazily if stale/absent. Returns null when
 * no registry has ever been built (gate inactive). Never throws — a build
 * failure degrades to the cached last-good, or null.
 */
export async function getGiRegistry(env: AppEnv, acumaticaUsername: string): Promise<GiRegistry | null> {
  for (;;) {
    if (latest && isFresh(latest)) return latest;
    if ((retryAt.get(acumaticaUsername) ?? 0) > Date.now()) return latest;
    if (building) {
      // Someone else's build. If it fails, go round again and try as this user.
      await building;
      continue;
    }
    const build = loadOrBuild(env, acumaticaUsername).then(({ registry, retrySeconds }) => {
      // Skip if the cache was cleared while this build was running.
      if (building !== build) return;
      building = null;
      latest = registry;
      if (retrySeconds) retryAt.set(acumaticaUsername, Date.now() + retrySeconds * 1000);
      else retryAt.clear();
    });
    building = build;
    await build;
  }
}

/** `retrySeconds` is set when no fresh registry could be built. Never throws. */
async function loadOrBuild(
  env: AppEnv,
  acumaticaUsername: string
): Promise<{ registry: GiRegistry | null; retrySeconds?: number }> {
  const startedIn = generation;
  const cached = await getCached<GiRegistry>(env.store, REGISTRY_CACHE_KEY);
  if (cached && isFresh(cached)) return { registry: cached };

  // Stale or absent → attempt a rebuild with the caller's token.
  let built: GiRegistry;
  try {
    built = await buildRegistry(env, acumaticaUsername);
  } catch (error) {
    logError("gi_registry_build", error instanceof Error ? error.message : String(error));
    // Serve the cached last-good if there is one — keeps the gate enforced
    // rather than flapping to inactive.
    const notInstalled = error instanceof AcumaticaApiError && error.statusCode === 404;
    return { registry: cached ?? null, retrySeconds: notInstalled ? RETRY_NOT_INSTALLED_SECONDS : RETRY_SECONDS };
  }

  if (generation === startedIn) await setCached(env.store, REGISTRY_CACHE_KEY, built, REGISTRY_DURABLE_TTL);
  return { registry: built };
}

async function buildRegistry(env: AppEnv, acumaticaUsername: string): Promise<GiRegistry> {
  const client = new AcumaticaClient(env, acumaticaUsername);

  const maxRecords = await getConfig(env.store, "acumatica_max_records", env.ACUMATICA_MAX_RECORDS);
  const pageSize = parsePositiveIntConfig(maxRecords, 1000);

  // The two feeds + $metadata. $metadata reuses the shared gi_metadata cache.
  const [giRows, fieldRows, metaXml] = await Promise.all([
    fetchFeed<FeedGiRow>(client, FEED_REGISTRY_GI, pageSize, "Name"),
    fetchFeed<FeedFieldRow>(client, FEED_FIELDS_GI, pageSize, "Name,LineNbr"),
    loadGiMetadata(env, client, acumaticaUsername, "gi_registry_build").then((xml) => xml ?? ""),
  ]);
  // Fetched after the others, not alongside them: three parallel requests is
  // the default per-user concurrency cap, and a fourth would queue behind it.
  const functions = parseEdmxFunctions(metaXml);
  const paramRows = functions.size
    ? await fetchFeed<FeedParamRow>(client, FEED_PARAMS_GI, pageSize, "Name,ParamName").catch((error) => {
        logError("gi_registry_build", `${FEED_PARAMS_GI} unavailable — parameters carry no labels/defaults: ${error instanceof Error ? error.message : String(error)}`);
        return [] as FeedParamRow[];
      })
    : [];

  const registry = assembleRegistry({
    giRows,
    fieldRows,
    edmxTypes: parseEdmxTypes(metaXml),
    builtAt: new Date().toISOString(),
    endpointVersion: env.ACUMATICA_ENDPOINT_VERSION,
  });

  for (const entry of registry.gis) {
    const fn = findGiFunction(functions, entry.giName);
    if (!fn || fn === "ambiguous" || fn.unparsed) continue;
    const rows = paramRows.filter((r) => r.Name?.trim() === entry.giName);
    entry.parameters = enrichParams(fn.params, rows);
  }
  return registry;
}

/**
 * Read a feed GI in full, paging past the per-request record cap.
 *
 * The first page is fetched exactly as before (no `$skip`); paging only starts
 * if that page comes back full. Later pages are best-effort — an endpoint that
 * rejects `$skip` degrades to "what we already have" rather than failing the
 * whole registry build.
 */
async function fetchFeed<T>(
  client: AcumaticaClient,
  giName: string,
  pageSize: number,
  orderBy: string
): Promise<T[]> {
  // $skip paging is only sound over a stable sort. GI results are otherwise
  // unordered, so a page boundary could silently repeat or omit rows — and an
  // omitted row costs a GI its column text with no error to notice. Verified
  // supported on the 25R2 GI OData endpoint.
  const first = await client.getOData<ODataValue<T>>(
    giName,
    "gi_registry_build",
    {},
    { $top: String(pageSize), $orderby: orderBy }
  );
  const rows = first.value || [];
  if (rows.length < pageSize) return rows;

  for (let page = 1; page < FEED_MAX_PAGES; page++) {
    let next: T[];
    try {
      const resp = await client.getOData<ODataValue<T>>(
        giName,
        "gi_registry_build",
        {},
        { $top: String(pageSize), $skip: String(page * pageSize), $orderby: orderBy }
      );
      next = resp.value || [];
    } catch (error) {
      logError(
        "gi_registry_build",
        `${giName}: paging stopped at ${rows.length} rows — ${error instanceof Error ? error.message : String(error)}`
      );
      return rows;
    }
    rows.push(...next);
    if (next.length < pageSize) return rows;
  }

  logError(
    "gi_registry_build",
    `${giName}: hit the ${FEED_MAX_PAGES}-page cap at ${rows.length} rows; later GIs may lose their curated column descriptions.`
  );
  return rows;
}
