// SPDX-License-Identifier: Apache-2.0

/** Settings read from environment variables, checked once at startup. */
export interface ServerConfig {
  /** Origin that users and Acumatica see, e.g. https://mcp.example.com. */
  publicUrl: URL;
  port: number;
  dataDir: string;
  /** Take the client address from X-Forwarded-For. Only safe behind our proxy. */
  trustProxy: boolean;
  /** Days of audit log to keep. 0 keeps everything. */
  auditRetentionDays: number;
  /** Application settings, passed to handlers as part of `c.env`. */
  app: AppSettings;
}

export interface AppSettings {
  ACUMATICA_URL: string;
  ACUMATICA_TENANT: string;
  ACUMATICA_ENDPOINT_VERSION: string;
  ACUMATICA_MAX_RECORDS: string;
  ACUMATICA_CLIENT_ID: string;
  ACUMATICA_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  ADMIN_SECRET?: string;
  ALLOWED_REDIRECT_HOSTS?: string;
  [name: string]: string | undefined;
}

export class ConfigError extends Error {}

const REQUIRED = [
  "PUBLIC_URL",
  "ACUMATICA_URL",
  "ACUMATICA_TENANT",
  "ACUMATICA_CLIENT_ID",
  "ACUMATICA_CLIENT_SECRET",
  "COOKIE_ENCRYPTION_KEY",
];
const MIN_ADMIN_SECRET_LENGTH = 16;
const MAX_RETENTION_DAYS = 36_500;

export function loadConfig(env: Record<string, string | undefined>): ServerConfig {
  const problems: string[] = [];
  for (const name of REQUIRED) {
    if (!env[name]?.trim()) problems.push(`${name} is not set.`);
  }

  let publicUrl: URL | undefined;
  if (env.PUBLIC_URL?.trim()) {
    try {
      publicUrl = new URL(env.PUBLIC_URL.trim());
    } catch {
      problems.push("PUBLIC_URL is not a valid URL.");
    }
    if (publicUrl) {
      const local = publicUrl.hostname === "localhost" || publicUrl.hostname === "127.0.0.1";
      if (publicUrl.protocol !== "https:" && !(local && publicUrl.protocol === "http:")) {
        problems.push("PUBLIC_URL must start with https:// (http:// is allowed for localhost only).");
      }
      if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash || publicUrl.username) {
        problems.push("PUBLIC_URL must be only a scheme and host, with no path.");
      }
    }
  }

  // Used directly as an AES-256 key.
  if (env.COOKIE_ENCRYPTION_KEY?.trim() && !/^[0-9a-fA-F]{64}$/.test(env.COOKIE_ENCRYPTION_KEY)) {
    problems.push("COOKIE_ENCRYPTION_KEY must be 64 hexadecimal characters (openssl rand -hex 32).");
  }
  if (env.ADMIN_SECRET && env.ADMIN_SECRET.length < MIN_ADMIN_SECRET_LENGTH) {
    problems.push(`ADMIN_SECRET must be at least ${MIN_ADMIN_SECRET_LENGTH} characters.`);
  }

  const port = wholeNumber("PORT", env.PORT, 8080, problems);
  const auditRetentionDays = wholeNumber("AUDIT_LOG_RETENTION_DAYS", env.AUDIT_LOG_RETENTION_DAYS, 0, problems);

  if (auditRetentionDays > MAX_RETENTION_DAYS) {
    problems.push(`AUDIT_LOG_RETENTION_DAYS must be at most ${MAX_RETENTION_DAYS}. Use 0 to keep everything.`);
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n  - ${problems.join("\n  - ")}`);
  }

  // Copied by prefix so that no setting can be forgotten here. A dropped
  // ACUMATICA_PRODUCTION_HOST would silently turn off the host/tenant guard.
  const settings: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("ACUMATICA_") || name.startsWith("REDACT_")) settings[name] = value;
  }

  return {
    publicUrl: publicUrl!,
    port,
    dataDir: env.DATA_DIR || "./data",
    trustProxy: env.TRUST_PROXY === "true",
    auditRetentionDays,
    app: {
      ...settings,
      ACUMATICA_URL: env.ACUMATICA_URL!,
      ACUMATICA_TENANT: env.ACUMATICA_TENANT!,
      ACUMATICA_CLIENT_ID: env.ACUMATICA_CLIENT_ID!,
      ACUMATICA_CLIENT_SECRET: env.ACUMATICA_CLIENT_SECRET!,
      ACUMATICA_ENDPOINT_VERSION: env.ACUMATICA_ENDPOINT_VERSION || "25.200.001",
      ACUMATICA_MAX_RECORDS: env.ACUMATICA_MAX_RECORDS || "1000",
      COOKIE_ENCRYPTION_KEY: env.COOKIE_ENCRYPTION_KEY!,
      ADMIN_SECRET: env.ADMIN_SECRET || undefined,
      ALLOWED_REDIRECT_HOSTS: env.ALLOWED_REDIRECT_HOSTS || undefined,
    },
  };
}

function wholeNumber(name: string, value: string | undefined, fallback: number, problems: string[]): number {
  if (!value?.trim()) return fallback;
  if (!/^\d+$/.test(value.trim())) {
    problems.push(`${name} must be a whole number.`);
    return fallback;
  }
  return parseInt(value, 10);
}
