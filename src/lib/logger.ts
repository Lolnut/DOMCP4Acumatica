// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

import { redactParamsForLog } from "./redact";

type LogRecord = Record<string, unknown>;

let persist: ((record: LogRecord) => void) | undefined;

/** Set once at startup: where audit records are kept, besides stdout. */
export function setAuditSink(sink: (record: LogRecord) => void): void {
  persist = sink;
}

/** Write an audit record to stdout (stderr for errors) and to the audit log. */
export function logRecord(record: LogRecord): void {
  const line = JSON.stringify(record);
  if (record.level === "error") console.error(line);
  else console.log(line);
  persist?.(record);
}

export interface HttpCallEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  params: Record<string, unknown>;
  endpoint: string;
  statusCode: number;
  durationMs: number;
  recordCount?: number;
}

/**
 * Log a single HTTP roundtrip to Acumatica. One tool invocation may
 * produce multiple of these (e.g. a retry after 401). Distinct from
 * `tool_invocation`, which is the MCP-level outcome as seen by the model.
 */
export function logHttpCall(entry: HttpCallEntry): void {
  logRecord({
    level: "info",
    type: "acumatica_http_call",
    ...entry,
    // Filters can contain SSN- or card-shaped values, and this is kept long term.
    params: redactParamsForLog(entry.params),
  });
}

export function logError(tool: string, error: unknown): void {
  logRecord({
    level: "error",
    type: "tool_error",
    timestamp: new Date().toISOString(),
    tool,
    error: error instanceof Error ? error.message : String(error),
  });
}

export function logAuthEvent(
  eventType:
    | "login_success"
    | "login_denied"
    | "consent_accepted"
    | "callback_state_mismatch",
  username: string,
  details?: Record<string, unknown>
): void {
  logRecord({
    level: "info",
    type: "auth_event",
    timestamp: new Date().toISOString(),
    eventType,
    username,
    ...details,
  });
}

/**
 * Log a privileged action taken from the admin console. Emitted for anything
 * that reaches outside the console itself — notably the authenticated preflight
 * checks, which call Acumatica using a *user's* token, so the call also lands in
 * Acumatica's own audit trail under that user's name. Recording it here makes
 * the "why did my account query Acumatica?" question answerable.
 */
export function logAdminAction(
  action: string,
  details?: Record<string, unknown>
): void {
  logRecord({
    level: "info",
    type: "admin_action",
    timestamp: new Date().toISOString(),
    action,
    ...details,
  });
}

export function logRedaction(
  tool: string,
  acumaticaUsername: string,
  redactedFields: string[]
): void {
  logRecord({
    level: "info",
    type: "field_redaction",
    timestamp: new Date().toISOString(),
    tool,
    acumaticaUsername,
    redactedFields,
    redactedCount: redactedFields.length,
  });
}

export interface RateLimitEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  /** Which cap was hit. */
  limit: "concurrent" | "per_minute";
  /** The configured value of that cap at the time of the hit. */
  limitValue: number;
  retryAfterSeconds: number;
  /** ms spent queued for a concurrency slot before giving up (concurrent only). */
  waitedMs?: number;
}

/**
 * Log a rate-limit rejection. Emitted as its own event type (rather than being
 * folded into `tool_error`) so an operator can see throttling separately from
 * genuine Acumatica failures and tune the configurable caps against real data.
 */
export function logRateLimit(entry: RateLimitEntry): Record<string, unknown> {
  const record = {
    level: "warn",
    type: "rate_limit_hit",
    ...entry,
  };
  logRecord(record);
  return record;
}

export interface MutationEntry {
  timestamp: string;
  tool: string;
  acumaticaUsername: string;
  entity: string;
  /** Key of the created/updated record (e.g. CustomerID), if available. */
  recordKey?: string;
  /**
   * Payload field names + (redacted) values that were sent to Acumatica.
   * Values have already been run through name-based redaction before logging
   * so sensitive fields (SSN, salary, etc.) do not appear in the audit trail.
   */
  fields: Record<string, unknown>;
  /** True when this was a dry-run preview — no write was sent to Acumatica. */
  dryRun: boolean;
}

/**
 * Log an attempted mutation (write) tool call. Emitted for both dry-run
 * previews and committed writes so every mutation attempt is in the trail.
 * Field values are redacted by the caller before being passed here.
 */
export function logMutation(entry: MutationEntry): Record<string, unknown> {
  const record = {
    level: "info",
    type: "write_mutation",
    ...entry,
  };
  logRecord(record);
  return record;
}
