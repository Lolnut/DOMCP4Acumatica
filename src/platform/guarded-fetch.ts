// SPDX-License-Identifier: Apache-2.0

import { Resolver as DnsResolver } from "node:dns";
import type { LookupAddress } from "node:dns";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";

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

const DNS_TIMEOUT_MS = 5_000;
const FETCH_TIMEOUT_MS = 10_000;
/** Just over the OAuth library's own 5 KB limit. */
const MAX_DOCUMENT_BYTES = 6 * 1024;

/** The library asks again at every step of a login and every token refresh. */
const CACHE_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 100;
const cache = new Map<string, { expires: number; body: string; headers: Array<[string, string]> }>();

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

/**
 * Not dns.lookup(): that runs on a small thread pool shared with every other
 * lookup and can't be cancelled, so names that never answer would also block
 * the lookup of the Acumatica host.
 */
export function dnsResolver(timeoutMs = DNS_TIMEOUT_MS, servers?: string[]): Resolver {
  return (hostname, callback) => {
    const dns = new DnsResolver();
    if (servers) dns.setServers(servers);
    const timer = setTimeout(() => dns.cancel(), timeoutMs);
    const addresses: LookupAddress[] = [];
    let waiting = 2;
    let failure: NodeJS.ErrnoException | null = null;
    // Most names have only one kind of address, so one failure is fine.
    const done = (family: number) => (err: NodeJS.ErrnoException | null, found: string[]) => {
      if (err) failure = err;
      else addresses.push(...found.map((address) => ({ address, family })));
      if (--waiting > 0) return;
      clearTimeout(timer);
      if (addresses.length > 0) callback(null, addresses.sort((a, b) => a.family - b.family));
      else callback(failure, []);
    };
    dns.resolve4(hostname, done(4));
    dns.resolve6(hostname, done(6));
  };
}

/** A `lookup` for net.connect that fails if any resolved address is not public. */
export function publicOnlyLookup(resolver: Resolver = dnsResolver()): LookupFunction {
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

  // Names without a dot are never public: localhost, or another container.
  if (!isIP(host) && !host.includes(".")) throw new Error(`Refusing to connect to ${host}: not a public name`);

  const cached = cache.get(url.href);
  if (cached && cached.expires > Date.now()) return new Response(cached.body, { headers: cached.headers });
  cache.delete(url.href);

  const response = await readDocument(
    (onResponse) =>
      request(
        url,
        { method: "GET", headers: Object.fromEntries(new Headers(init.headers)), lookup: publicOnlyLookup(), agent: false },
        onResponse
      ),
    init.signal
  );
  if (response.ok) {
    if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(url.href, {
      expires: Date.now() + CACHE_MS,
      body: await response.clone().text(),
      headers: [...response.headers],
    });
  }
  return response;
}

/**
 * Send a request and read the whole reply before returning it. The OAuth
 * library stops its own timer once headers arrive and doesn't cancel replies it
 * rejects, so a hostile site could otherwise hold connections open for good.
 */
export function readDocument(
  send: (onResponse: (res: IncomingMessage) => void) => ClientRequest,
  signal?: AbortSignal,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let req: ClientRequest | undefined;
    const settle = (result: Response | Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      req?.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onAbort = () => settle(new Error("Metadata request aborted"));
    const timer = setTimeout(() => settle(new Error("Metadata request timeout")), timeoutMs);

    req = send((res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
        // Redirects are refused: the target would need all the same checks.
        return settle(new Error(`Refusing the metadata response (HTTP ${status})`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_DOCUMENT_BYTES) return settle(new Error("Metadata response is too large"));
        chunks.push(chunk);
      });
      res.on("error", settle);
      res.on("end", () => {
        const headers = new Headers({ "content-type": res.headers["content-type"] ?? "application/json" });
        const body = status === 204 || status === 205 ? null : Buffer.concat(chunks).toString("utf8");
        settle(new Response(body, { status, headers }));
      });
    });
    req.on("error", settle);
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      settle(new Error("Refusing the metadata response (protocol upgrade)"));
    });
    req.on("close", () => settle(new Error("Metadata connection closed early")));
    signal?.addEventListener("abort", onAbort);
    if (signal?.aborted) onAbort();
    else req.end();
  });
}
