// SPDX-License-Identifier: Apache-2.0

/**
 * Stand-in for the `cloudflare:workers` module. The bundler points
 * @cloudflare/workers-oauth-provider here (see scripts/build.mjs); the library
 * only needs this base class to exist.
 */
export class WorkerEntrypoint {}
