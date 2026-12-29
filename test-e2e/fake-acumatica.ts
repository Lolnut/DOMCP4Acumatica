// SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * The parts of Acumatica the server talks to: login, user info, the canary
 * inquiry, and one Customer. Refresh tokens work once, as they do in Acumatica.
 */
export async function startFakeAcumatica() {
  const state = {
    username: "alice",
    canaryStatus: 200,
    userinfoStatus: 200,
    /** Lifetime of tokens issued at login. 1 makes the first tool call refresh. */
    loginTokenSeconds: 3600,
    refreshCount: 0,
    redirectUris: [] as string[],
    puts: [] as unknown[],
  };
  const liveRefreshTokens = new Set<string>();
  const liveAccessTokens = new Set<string>();
  let issued = 0;

  const issue = (expires_in: number) => {
    issued++;
    liveRefreshTokens.add(`refresh-${issued}`);
    liveAccessTokens.add(`access-${issued}`);
    return { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fake");
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(data === undefined ? "" : JSON.stringify(data));
    };

    if (url.pathname === "/identity/connect/token") {
      const form = new URLSearchParams(body);
      if (form.get("client_secret") !== "client-secret") return send(400, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        state.redirectUris.push(form.get("redirect_uri")!);
        return send(200, issue(state.loginTokenSeconds));
      }
      if (form.get("grant_type") === "refresh_token") {
        state.refreshCount++;
        await new Promise((r) => setTimeout(r, 50));
        if (!liveRefreshTokens.delete(form.get("refresh_token")!)) return send(400, { error: "invalid_grant" });
        return send(200, issue(3600));
      }
      return send(400, { error: "unsupported_grant_type" });
    }

    if (!liveAccessTokens.has((req.headers.authorization ?? "").replace("Bearer ", ""))) return send(401);

    if (url.pathname === "/identity/connect/userinfo") {
      if (state.userinfoStatus !== 200) return send(state.userinfoStatus);
      return send(200, { preferred_username: state.username, name: `${state.username} <b>` });
    }
    if (url.pathname === "/t/Test/api/odata/gi/MCPAccess") return send(state.canaryStatus, { value: [] });
    if (url.pathname.startsWith("/entity/Default/25.200.001/Customer")) {
      if (req.method === "PUT") state.puts.push(JSON.parse(body));
      return send(200, {
        CustomerID: { value: "C001" },
        CustomerName: { value: "Acme" },
        TaxRegistrationID: { value: "12-3456789" },
        SocialSecurityNumber: { value: "123-45-6789" },
      });
    }
    return send(404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Sign every user out, as an administrator or a long absence would. */
    revokeAllTokens: () => {
      liveRefreshTokens.clear();
      liveAccessTokens.clear();
    },
    close: () => server.close(),
  };
}
