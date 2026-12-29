// SPDX-License-Identifier: Apache-2.0

import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";

/**
 * fetch() for URLs chosen by someone else.
 *
 * An OAuth client can identify itself with a metadata URL, and the server must
 * fetch it before anyone has signed in. Unrestricted, that lets any caller
 * reach this Droplet's private network, including the DigitalOcean metadata
 * service at 169.254.169.254. So: HTTPS on port 443 only, public addresses
 * only, and no redirects. The address check happens inside the connection's
 * own DNS lookup, so the address checked is the address used.
 */

const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedV4.addSubnet(network, prefix, "ipv4");
}

// Only 2000::/3 is public IPv6. Inside it, block the ranges that are reserved
// or that embed an IPv4 address (Teredo, 6to4).
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
blockedV6.addSubnet("2001::", 23, "ipv6");
blockedV6.addSubnet("2001:db8::", 32, "ipv6");
blockedV6.addSubnet("2002::", 16, "ipv6");
blockedV6.addSubnet("3fff::", 20, "ipv6");

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blockedV4.check(address, "ipv4");
    case 6:
      return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
    default:
      return false;
  }
}

type Resolver = (
  hostname: string,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void;

const systemResolver: Resolver = (hostname, callback) => dnsLookup(hostname, { all: true }, callback);

/** A `lookup` for net.connect that fails if any resolved address is not public. */
export function publicOnlyLookup(resolver: Resolver = systemResolver): LookupFunction {
  return (hostname, options, callback) => {
    resolver(hostname, (err, addresses) => {
      if (err) return callback(err, "", 0);
      if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
        return callback(new Error(`Refusing to connect to ${hostname}: not a public address`), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

export async function guardedFetch(
  input: string | URL,
  init: { headers?: HeadersInit; signal?: AbortSignal } = {}
): Promise<Response> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) {
    throw new Error("Refusing to fetch: only plain https:// URLs on port 443 are allowed");
  }
  // An IP literal never goes through DNS, so the lookup check would not run.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) {
    throw new Error(`Refusing to connect to ${host}: not a public address`);
  }

  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        lookup: publicOnlyLookup(),
        signal: init.signal,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(new Error(`Refusing to follow a redirect (HTTP ${status})`));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
        const hasBody = status !== 204 && status !== 205;
        if (!hasBody) res.resume();
        resolve(
          new Response(hasBody ? (Readable.toWeb(res) as ReadableStream<Uint8Array>) : null, { status, headers })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}
