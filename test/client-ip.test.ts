// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert";
import { rateLimitKey } from "../src/lib/client-ip.ts";

test("IPv4 addresses count one by one, IPv6 addresses by /64", () => {
  assert.equal(rateLimitKey("203.0.113.7"), "203.0.113.7");
  const key = rateLimitKey("2001:db8:1:2::1");
  assert.equal(rateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), key);
  assert.notEqual(rateLimitKey("2001:db8:1:3::1"), key);
  assert.equal(rateLimitKey("2001:db8::1"), rateLimitKey("2001:db8:0:0:5::"));
  assert.equal(rateLimitKey("unknown"), "unknown");
});
