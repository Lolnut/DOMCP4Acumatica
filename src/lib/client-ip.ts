// SPDX-License-Identifier: Apache-2.0

/** Internal request header carrying the caller's IP address. Set only by app.ts. */
export const CLIENT_IP_HEADER = "x-mcp-client-ip";

/**
 * What to count attempts by. One IPv6 customer usually controls a whole /64
 * network, so counting single addresses would let them start over at will.
 */
export function rateLimitKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head, tail] = address.split("%")[0].split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array<string>(zeros).fill("0"), ...end].slice(0, 4).join(":") + "::/64";
}
