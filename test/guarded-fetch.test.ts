// SPDX-License-Identifier: Apache-2.0

import { test } from "node:test";
import assert from "node:assert";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { createSocket } from "node:dgram";
import { createServer, request } from "node:http";
import type { RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { dnsResolver, guardedFetch, isPublicAddress, readDocument, publicOnlyLookup } from "../src/platform/guarded-fetch.ts";

test("private, local, reserved and IPv4-embedding addresses are not public", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "fc00::1", "fd12::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:8.8.8.8", "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::", "2001::1", "2001:db8::1",
    "", "localhost", "127.1",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450::1"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

const resolvesTo = (...addresses: string[]) =>
  publicOnlyLookup((_host, callback) =>
    callback(null, addresses.map((address): LookupAddress => ({ address, family: address.includes(":") ? 6 : 4 })))
  );

function run(lookup: ReturnType<typeof publicOnlyLookup>, all: boolean): Promise<unknown> {
  return new Promise((resolve, reject) =>
    lookup("client.example.com", { all }, (err, address) => (err ? reject(err) : resolve(address)))
  );
}

test("a name is refused if any of its addresses is not public", async () => {
  await assert.rejects(run(resolvesTo("169.254.169.254"), true), /not a public address/);
  await assert.rejects(run(resolvesTo("8.8.8.8", "10.0.0.1"), true), /not a public address/);
  await assert.rejects(run(resolvesTo("8.8.8.8", "::1"), false), /not a public address/);
  await assert.rejects(run(resolvesTo(), true), /not a public address/);
  assert.equal(await run(resolvesTo("8.8.8.8"), false), "8.8.8.8");
  assert.deepEqual(await run(resolvesTo("8.8.8.8"), true), [{ address: "8.8.8.8", family: 4 }]);
});

/** A DNS server that answers A queries with 8.8.8.8 and AAAA with nothing, or never answers. */
async function withDns(answers: boolean, use: (server: string) => Promise<void>): Promise<void> {
  const socket = createSocket("udp4");
  socket.on("message", (query, from) => {
    if (!answers) return;
    let end = 12;
    while (query[end] !== 0) end += query[end] + 1;
    const isA = query.readUInt16BE(end + 1) === 1;
    const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, isA ? 1 : 0, 0, 0, 0, 0]);
    const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 8, 8, 8, 8]);
    socket.send(Buffer.concat([header, query.subarray(12, end + 5), isA ? record : Buffer.alloc(0)]), from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  try {
    await use(`127.0.0.1:${socket.address().port}`);
  } finally {
    socket.close();
  }
}

test("a name with only IPv4 addresses resolves", { timeout: 5000 }, () =>
  withDns(true, async (server) => {
    const found = await run(publicOnlyLookup(dnsResolver(2000, [server])), true);
    assert.deepEqual(found, [{ address: "8.8.8.8", family: 4 }]);
  }));

test("names that never answer are given up on and don't delay other lookups", { timeout: 5000 }, () =>
  withDns(false, async (server) => {
    const lookupFn = publicOnlyLookup(dnsResolver(1000, [server]));
    const started = Date.now();
    const stalled = Promise.allSettled(Array.from({ length: 20 }, () => run(lookupFn, true)));
    await lookup("localhost");
    assert.ok(Date.now() - started < 900);
    assert.ok((await stalled).every((result) => result.status === "rejected"));
    assert.ok(Date.now() - started < 2500);
  }));

test("guardedFetch refuses unsafe URLs before connecting", async () => {
  for (const url of [
    "http://example.com/client", "https://example.com:8443/client", "https://user@example.com/client",
    "https://127.0.0.1/client", "https://2130706433/client", "https://0x7f.1/client",
    "https://169.254.169.254/metadata/v1/", "https://[::1]/client", "https://[::ffff:127.0.0.1]/client",
    "https://localhost/client",
  ]) {
    await assert.rejects(guardedFetch(url), /Refusing/, url);
  }
});

/** Runs readDocument against a local server, then checks that no connection is left open. */
async function readFrom(listener: RequestListener, timeoutMs = 5000): Promise<Response> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await readDocument((onResponse) => request({ port, host: "127.0.0.1", agent: false }, onResponse), undefined, timeoutMs);
  } finally {
    // Fails the test by timing out if the client side is still connected.
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a normal document is returned", { timeout: 5000 }, async () => {
  const response = await readFrom((_req, res) => res.end('{"a":1}'));
  assert.deepEqual(await response.json(), { a: 1 });
  assert.equal((await readFrom((_req, res) => res.writeHead(404).end("no"))).status, 404);
});

test("replies that stall, never end, redirect or switch protocol are cut off", { timeout: 5000 }, async () => {
  await assert.rejects(readFrom((_req, res) => void res.writeHead(200).write("{"), 100), /timeout/);
  await assert.rejects(readFrom(() => {}, 100), /timeout/);
  await assert.rejects(
    readFrom((_req, res) => {
      res.writeHead(404);
      const timer = setInterval(() => res.write("x".repeat(1024)), 1);
      res.on("close", () => clearInterval(timer));
    }),
    /too large/
  );
  await assert.rejects(readFrom((_req, res) => res.writeHead(302, { Location: "http://127.0.0.1/" }).end()), /302/);
  await assert.rejects(
    readFrom((req) => void req.socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n")),
    /upgrade/
  );
  await assert.rejects(readFrom((req) => void req.socket.destroy()));
});
