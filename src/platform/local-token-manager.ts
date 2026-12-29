// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

// Explicit `.ts` so this module stays loadable by `node --test` (see tsconfig.json).
import type { IKeyValueStore } from "../lib/kv-store";
import type { ITokenManager, TokenResult } from "../lib/token-provider";
import type { StoredToken } from "../types/acumatica";
import { decryptString, encryptString } from "../lib/crypto.ts";
import {
  refreshAcumaticaToken,
  USER_TOKEN_TTL_SECONDS,
  type AcumaticaTokenConfig,
} from "../auth/acumatica-oauth.ts";

/**
 * Owns every user's Acumatica token.
 *
 * Acumatica rotates the refresh token on each use, so two refreshes of the
 * same token race: the loser is rejected and the user is signed out. All
 * concurrent callers for one user therefore share one refresh. The lock is in
 * memory, which is why only one server process may use a database.
 */
export class LocalTokenManager implements ITokenManager {
  private readonly store: IKeyValueStore;
  private readonly config: AcumaticaTokenConfig;
  private readonly encryptionKey: string;
  private readonly inflight = new Map<string, Promise<TokenResult>>();

  constructor(store: IKeyValueStore, config: AcumaticaTokenConfig, encryptionKey: string) {
    this.store = store;
    this.config = config;
    this.encryptionKey = encryptionKey;
  }

  getAccessToken(username: string): Promise<TokenResult> {
    const existing = this.inflight.get(username);
    if (existing) return existing;
    const pending = this.resolve(username).finally(() => this.inflight.delete(username));
    this.inflight.set(username, pending);
    return pending;
  }

  /** Save the token from a new login. `refresh_token` must already be encrypted. */
  async setToken(username: string, stored: StoredToken): Promise<void> {
    await this.store.put(keyFor(username), JSON.stringify(stored), {
      expirationTtl: USER_TOKEN_TTL_SECONDS,
    });
  }

  private async resolve(username: string): Promise<TokenResult> {
    let raw: string | null;
    let stored: StoredToken | null;
    try {
      raw = await this.store.get(keyFor(username));
      stored = raw ? (JSON.parse(raw) as StoredToken) : null;
    } catch (e) {
      logOutcome(username, "transient", "storage_read_error");
      return { status: "transient", message: e instanceof Error ? e.message : "storage error" };
    }

    if (!stored) {
      logOutcome(username, "reauth", "no_token");
      return {
        status: "reauth",
        message:
          "No Acumatica token found for your account. Please reconnect to re-authorize with Acumatica.",
      };
    }

    // Still has at least 60s of life — use it as-is.
    if (stored.expires_at > Date.now() + 60_000) {
      return { status: "ok", accessToken: stored.access_token };
    }

    if (!stored.refresh_token) {
      logOutcome(username, "reauth", "no_refresh_token");
      return {
        status: "reauth",
        message:
          "Your Acumatica session has expired and no refresh token is available. Please reconnect to re-authorize.",
      };
    }

    let refreshToken: string;
    try {
      refreshToken = await decryptString(stored.refresh_token, this.encryptionKey);
    } catch {
      // Corrupt record or rotated COOKIE_ENCRYPTION_KEY — unrecoverable.
      logOutcome(username, "reauth", "decrypt_failed");
      return {
        status: "reauth",
        message: "Your stored Acumatica credentials could not be read. Please reconnect to re-authorize.",
      };
    }

    const outcome = await refreshAcumaticaToken(this.config, refreshToken, username);
    let next: StoredToken | undefined;
    if (outcome.status === "ok") {
      next = {
        access_token: outcome.access_token,
        refresh_token: await encryptString(outcome.refresh_token, this.encryptionKey),
        expires_at: Date.now() + outcome.expires_in * 1000,
      };
    }

    // The user may have signed in again while the refresh was running. That
    // login is newer than anything this refresh learned, so use it instead of
    // overwriting it or reporting the old token as dead.
    if ((await this.store.get(keyFor(username))) !== raw) return this.resolve(username);

    if (next) {
      await this.setToken(username, next);
      return { status: "ok", accessToken: next.access_token };
    }

    if (outcome.status === "reauth") {
      logOutcome(username, "reauth", "refresh_4xx");
      return {
        status: "reauth",
        message:
          "Your Acumatica session has expired. Re-authorizing — reconnect the MCP server if you are not prompted automatically.",
      };
    }

    const detail = outcome.status === "transient" ? outcome.detail : "unknown";
    logOutcome(username, "transient", `refresh_${detail}`);
    return {
      status: "transient",
      message: `Acumatica token refresh failed (${detail}). Please try again shortly.`,
    };
  }
}

const keyFor = (username: string) => `user_token:${username}`;

/** Why a token could not be returned. Never logs token material. */
function logOutcome(username: string, status: string, reason: string): void {
  console.log(
    JSON.stringify({
      level: "warn",
      type: "token_resolve_outcome",
      timestamp: new Date().toISOString(),
      acumaticaUsername: username,
      status,
      reason,
    })
  );
}
