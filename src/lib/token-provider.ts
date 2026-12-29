// Copyright 2026 Hall Boys, Inc.
// Modified for the DOMCP4Acumatica fork.
// SPDX-License-Identifier: Apache-2.0

/**
 * Result of resolving an Acumatica access token for a user.
 *
 * `getAcumaticaTokenForUser()` maps this to a return value,
 * `ReauthRequiredError`, or a plain `Error`.
 */
export type TokenResult =
  | { status: "ok"; accessToken: string }
  /** Refresh token is permanently dead (no token, no refresh token, or a 4xx
   *  from IdentityServer). The caller revokes the MCP grant and re-auths. */
  | { status: "reauth"; message: string }
  /** Transient failure (5xx/429/network) — the same refresh token may work on
   *  retry, so the caller surfaces an error WITHOUT evicting the user. */
  | { status: "transient"; message: string };

/**
 * Serializes Acumatica token retrieval/refresh per user so concurrent MCP
 * sessions never race on IdentityServer's rotate-on-use refresh tokens.
 *
 * Implemented by LocalTokenManager (in-process lock, one server process).
 */
export interface ITokenProvider {
  /** Return a valid access token for the user, refreshing if necessary. */
  getAccessToken(username: string): Promise<TokenResult>;
}

/** Token access for the login flow, which also saves new tokens. */
export interface ITokenManager extends ITokenProvider {
  setToken(username: string, stored: import("../types/acumatica").StoredToken): Promise<void>;
}
