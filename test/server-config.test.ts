// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert";
import { ConfigError, loadConfig } from "../src/server-config.ts";

const valid = {
  PUBLIC_URL: "https://mcp.example.com",
  ACUMATICA_URL: "https://erp.example.com",
  ACUMATICA_TENANT: "Test",
  ACUMATICA_CLIENT_ID: "id",
  ACUMATICA_CLIENT_SECRET: "secret",
  COOKIE_ENCRYPTION_KEY: "ab".repeat(32),
};

const rejects = (overrides: Record<string, string | undefined>, pattern: RegExp) =>
  assert.throws(
    () => loadConfig({ ...valid, ...overrides }),
    (err: unknown) => err instanceof ConfigError && pattern.test(err.message)
  );

test("a minimal configuration gets safe defaults", () => {
  const config = loadConfig(valid);
  assert.equal(config.port, 8080);
  assert.equal(config.trustProxy, false);
  assert.equal(config.auditRetentionDays, 0);
  assert.equal(config.app.ACUMATICA_ENDPOINT_VERSION, "25.200.001");
  assert.equal(config.app.ADMIN_SECRET, undefined);
});

test("every problem is reported at once", () => {
  rejects({ ACUMATICA_URL: "", ACUMATICA_TENANT: undefined }, /ACUMATICA_URL[\s\S]*ACUMATICA_TENANT/);
});

test("unsafe or malformed values are refused", () => {
  rejects({ PUBLIC_URL: "http://mcp.example.com" }, /https/);
  rejects({ PUBLIC_URL: "https://mcp.example.com/path" }, /no path/);
  rejects({ PUBLIC_URL: "mcp.example.com" }, /PUBLIC_URL/);
  rejects({ COOKIE_ENCRYPTION_KEY: "short" }, /64 hexadecimal/);
  rejects({ COOKIE_ENCRYPTION_KEY: "zz".repeat(32) }, /64 hexadecimal/);
  rejects({ ADMIN_SECRET: "password" }, /ADMIN_SECRET/);
  rejects({ AUDIT_LOG_RETENTION_DAYS: "-1" }, /AUDIT_LOG_RETENTION_DAYS/);
  rejects({ AUDIT_LOG_RETENTION_DAYS: "999999999" }, /AUDIT_LOG_RETENTION_DAYS/);
  assert.equal(loadConfig({ ...valid, PUBLIC_URL: "http://localhost:8080" }).publicUrl.port, "8080");
});

test("host/tenant guard variables reach the application, including blank ones", () => {
  // The guard refuses a blank variable, so blank must not turn into absent.
  const { app } = loadConfig({ ...valid, ACUMATICA_PRODUCTION_HOST: "erp.example.com", ACUMATICA_SANDBOX_HOSTS: "" });
  assert.equal(app.ACUMATICA_PRODUCTION_HOST, "erp.example.com");
  assert.equal(app.ACUMATICA_SANDBOX_HOSTS, "");
});
