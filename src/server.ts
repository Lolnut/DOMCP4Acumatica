// SPDX-License-Identifier: Apache-2.0

import { mkdirSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { pickAcumaticaTargetEnv } from "./lib/acumatica-target";
import { track, whenIdle } from "./lib/in-flight";
import { setAuditSink } from "./lib/logger";
import { FileAuditLog } from "./platform/file-audit-log";
import { FileBlobStore } from "./platform/file-blob-store";
import { LocalTokenManager } from "./platform/local-token-manager";
import { SqliteStore } from "./platform/sqlite-store";
import { ConfigError, loadConfig, type ServerConfig } from "./server-config";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
/** Both shorter than stop_grace_period in compose.yaml. */
const CLOSE_CONNECTIONS_AFTER_MS = 20_000;
const GIVE_UP_AFTER_MS = 25_000;

let config: ServerConfig;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(err.message);
  process.exit(1);
}

// Everything under the data directory is private to this user.
process.umask(0o077);
mkdirSync(config.dataDir, { recursive: true });

const store = new SqliteStore(join(config.dataDir, "app.db"));
const auditLog = new FileAuditLog(join(config.dataDir, "logs"));
setAuditSink((record) => auditLog.append(record));

const tokenManager = new LocalTokenManager(
  store,
  {
    target: pickAcumaticaTargetEnv(config.app),
    clientId: config.app.ACUMATICA_CLIENT_ID,
    clientSecret: config.app.ACUMATICA_CLIENT_SECRET,
  },
  config.app.COOKIE_ENCRYPTION_KEY
);

const app = createApp({
  config,
  store,
  tokenManager,
  auditLog,
  indexStore: new FileBlobStore(join(config.dataDir, "index")),
});

function cleanUp(): void {
  try {
    store.purgeExpired();
    auditLog.prune(config.auditRetentionDays);
  } catch (err) {
    console.error("Cleanup failed:", err);
  }
}
cleanUp();
const cleanupTimer = setInterval(cleanUp, CLEANUP_INTERVAL_MS);

const server = serve(
  {
    port: config.port,
    fetch: async (request, { incoming }) => {
      try {
        return await track(app(request, (incoming as IncomingMessage).socket.remoteAddress));
      } catch (err) {
        console.error("Unhandled error:", err);
        return new Response("Internal server error", { status: 500 });
      }
    },
  },
  ({ port }) => console.log(`Listening on port ${port} as ${config.publicUrl.origin}`)
) as Server;

let stopping = false;
function shutDown(signal: string): void {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, finishing open requests`);
  clearInterval(cleanupTimer);
  setTimeout(() => server.closeAllConnections(), CLOSE_CONNECTIONS_AFTER_MS);
  setTimeout(() => {
    console.error("Stopping with work still running");
    process.exit(1);
  }, GIVE_UP_AFTER_MS);
  server.close(async () => {
    await whenIdle();
    store.close();
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => shutDown("SIGTERM"));
process.on("SIGINT", () => shutDown("SIGINT"));
