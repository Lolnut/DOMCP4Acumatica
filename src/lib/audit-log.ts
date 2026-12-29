// SPDX-License-Identifier: Apache-2.0

export type AuditEntry = Record<string, unknown>;

export interface AuditQuery {
  /** Inclusive UTC dates, YYYY-MM-DD. */
  dates: string[];
  matches: (entry: AuditEntry) => boolean;
  /** Stop once this many matching entries are found. */
  limit: number;
  timeBudgetMs: number;
}

export interface AuditQueryResult {
  /** Newest first. */
  entries: AuditEntry[];
  filesRead: number;
  timedOut: boolean;
}

/** Durable audit trail behind the admin console's log viewer. */
export interface IAuditLog {
  /** Whether the last append failed, for example because the disk is full. */
  readonly writeFailed: boolean;
  append(entry: AuditEntry): void;
  query(query: AuditQuery): Promise<AuditQueryResult>;
}
