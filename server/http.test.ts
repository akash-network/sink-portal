import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { web3 } from "@coral-xyz/anchor";
import { toBech32 } from "@cosmjs/encoding";
import { parseConfig } from "./config";
import { createPortalServer } from "./http";
import idl from "./chain/idls/akt.json";

async function rawStatus(port: number, target: string) {
  const socket = connect(port, "127.0.0.1");
  socket.end(
    `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
  );
  let reply = "";
  for await (const chunk of socket) reply += chunk;
  return Number(reply.split(" ", 2)[1]);
}

test("portal serves its build, bounds the proxy, and fails unavailable chains without leaking configuration", async (t) => {
  await mkdir(".cache", { recursive: true });
  const dist = await mkdtemp(".cache/portal-http-");
  t.after(() => rm(dist, { recursive: true, force: true }));
  await writeFile(
    join(dist, "index.html"),
    "<!doctype html><title>Portal build</title>",
  );
  await writeFile(join(dist, "build.json"), '{"id":"current-build"}');
  await mkdir(join(dist, "chunks"));
  for (const asset of [
    "app.js",
    "chunks/akash-wallets-CPsdOjqM.js",
    "chunks/unversioned.js",
  ])
    await writeFile(join(dist, asset), "export {};");
  await mkdir(join(dist, "token"));
  await writeFile(join(dist, "token", "akt.json"), '{"name":"AKT"}');
  const requests: {
    method: string | undefined;
    url: string | undefined;
    body: string;
  }[] = [];
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    requests.push({ method: request.method, url: request.url, body });
    // A slow genesis keeps concurrent configuration reads in flight together.
    if (body.includes('"genesis"'))
      await new Promise((resolve) => setTimeout(resolve, 200));
    response.setHeader("Content-Type", "application/json");
    response.end('{"jsonrpc":"2.0","id":1,"result":{"fixture":true}}');
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const program = new web3.PublicKey(idl.address);
  const settings = {
    origin: "http://127.0.0.1:8080",
    allowedOrigins: ["http://127.0.0.1:5173"],
    dist,
    akash: {
      rpcUrl: endpoint,
      restUrl: endpoint,
      chainId: "test-chain-1",
      genesisTime: "2026-10-12T15:29:30.455284000Z",
    },
    solana: {
      rpcUrl: endpoint,
      genesisHash: program.toBase58(),
      programId: program.toBase58(),
      mint: web3.PublicKey.findProgramAddressSync(
        [Buffer.from("mint")],
        program,
      )[0].toBase58(),
    },
  };
  const server = createPortalServer(parseConfig(settings));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const listening = server.address();
  assert.ok(listening && typeof listening !== "string");
  const origin = `http://127.0.0.1:${listening.port}`;
  const home = await fetch(origin);
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("cache-control"), "no-store");
  assert.match(await home.text(), /Portal build/);
  for (const asset of ["app.js", "build.json", "chunks/unversioned.js"]) {
    const response = await fetch(`${origin}/${asset}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const chunk = await fetch(`${origin}/chunks/akash-wallets-CPsdOjqM.js`);
  assert.equal(chunk.status, 200);
  assert.equal(
    chunk.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(await chunk.text(), "export {};");
  const missingChunk = await fetch(`${origin}/chunks/missing-CPsdOjqM.js`);
  assert.equal(missingChunk.status, 404);
  assert.equal(missingChunk.headers.get("cache-control"), "no-store");
  assert.match(
    home.headers.get("content-security-policy") ?? "",
    /script-src 'self'/,
  );
  assert.match(
    home.headers.get("content-security-policy") ?? "",
    /wss:\/\/relay.walletconnect.com/,
  );
  assert.match(
    home.headers.get("content-security-policy") ?? "",
    /frame-ancestors 'none'/,
  );
  assert.equal(
    home.headers.get("cross-origin-opener-policy"),
    "same-origin-allow-popups",
  );
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.equal(
    home.headers.get("strict-transport-security"),
    null,
    "HSTS is only sent for an HTTPS origin",
  );
  assert.equal(server.timeout, 120_000);
  const token = await fetch(`${origin}/token/akt.json`);
  assert.equal(token.headers.get("access-control-allow-origin"), "*");
  const escaped = await fetch(`${origin}/token/..%2fapp.js`);
  assert.equal(escaped.status, 200);
  assert.equal(
    escaped.headers.get("access-control-allow-origin"),
    null,
    "CORS follows the served file, not the raw path",
  );
  // A request target that names another host must not serve the app: browser code
  // would read the path as that host.
  for (const target of [
    "//evil.example/",
    "/\\evil.example/",
    "http://evil.example/",
  ])
    assert.equal(await rawStatus(listening.port, target), 400, target);
  assert.equal((await fetch(`${origin}/%E0%A4%A`)).status, 400);
  const health = await fetch(`${origin}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(
    (await fetch(`${origin}/healthz`, { method: "HEAD" })).status,
    200,
  );
  assert.equal(
    (await fetch(`${origin}/healthz`, { method: "POST" })).status,
    404,
  );
  for (const query of ["id=7", "id=bad", "tx=bad", "id=bad&tx=bad"]) {
    const response = await fetch(`${origin}/api/receipt?${query}`);
    assert.equal(response.status, 400);
  }
  assert.equal((await fetch(`${origin}/api/transfers?sender=bad`)).status, 400);
  for (const query of ["sender=bad", "other=wallet", "sender=a&sender=b"]) {
    assert.equal((await fetch(`${origin}/api/quota?${query}`)).status, 400);
  }
  assert.equal(
    (await fetch(`${origin}/api/quota`, { method: "POST" })).status,
    404,
  );
  assert.equal(requests.length, 0, "Malformed lookups must not reach a chain");
  const request = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://127.0.0.1:5173",
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"status"}',
  };
  const allowed = await fetch(`${origin}/rpc/akash`, request);
  assert.equal(allowed.status, 200);
  assert.equal(
    allowed.headers.get("access-control-allow-origin"),
    request.headers.origin,
  );
  assert.deepEqual(await allowed.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: { fixture: true },
  });
  assert.equal(requests.length, 1);
  const forbidden = await fetch(`${origin}/rpc/akash`, {
    ...request,
    headers: { ...request.headers, origin: "https://attacker.invalid" },
  });
  assert.equal(forbidden.status, 400);
  const oversized = await fetch(`${origin}/rpc/akash`, {
    ...request,
    body: " ".repeat(65537),
  });
  assert.equal(oversized.status, 400);
  assert.equal(
    requests.length,
    1,
    "Rejected proxy requests must not reach upstream",
  );
  const disabled = await fetch(`${origin}/api/faucet`, {
    ...request,
    body: JSON.stringify({ chain: "akash", address: "unused" }),
  });
  assert.equal(disabled.status, 404);
  assert.equal(requests.length, 1, "Disabled faucet must never query or sign");
  const unavailable = await fetch(`${origin}/api/config`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.deepEqual(await unavailable.json(), {
    error:
      "Network verification is temporarily unavailable. Try again shortly.",
  });
  const sender = toBech32("akash", new Uint8Array(20).fill(1));
  const reads = requests.length;
  const foreign: Record<string, string>[] = [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: "https://attacker.invalid" },
  ];
  for (const headers of foreign)
    assert.equal(
      (await fetch(`${origin}/api/transfers?sender=${sender}`, { headers }))
        .status,
      400,
      JSON.stringify(headers),
    );
  assert.equal(
    requests.length,
    reads,
    "other sites' requests never go upstream",
  );
  assert.equal(
    (
      await fetch(`${origin}/api/config`, {
        headers: { "sec-fetch-site": "same-origin" },
      })
    ).status,
    503,
  );
  const genesisReads = () =>
    requests.filter((entry) => entry.body.includes('"genesis"')).length;
  const before = genesisReads();
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, () => fetch(`${origin}/api/config`)),
  );
  assert.deepEqual(
    concurrent.map((response) => response.status),
    [503, 503, 503, 503, 503],
  );
  assert.equal(
    genesisReads() - before,
    1,
    "concurrent configuration reads share one upstream verification",
  );
  assert.equal((await fetch(`${origin}/api/config`)).status, 503);
  assert.equal(genesisReads() - before, 2, "a failure is never cached");
  const quota = await fetch(`${origin}/api/quota`);
  assert.equal(quota.status, 503);
  assert.equal(quota.headers.get("cache-control"), "no-store");
  assert.deepEqual(
    await quota.json(),
    await (await fetch(`${origin}/api/config`)).json(),
  );
  const solanaReads = () =>
    requests.filter((entry) => entry.body.includes('"getGenesisHash"')).length;
  const beforeRecipient = solanaReads();
  const key = program.toBase58();
  for (const query of [
    "",
    "?address=",
    `?sender=${key}`,
    `?address=${key}&address=${key}`,
    `?address=1${key}`,
    "?address=0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
  ])
    assert.equal(
      (await fetch(`${origin}/api/recipient${query}`)).status,
      400,
      query,
    );
  assert.equal(
    solanaReads(),
    beforeRecipient,
    "malformed destinations never reach Solana",
  );
  const recipientChecks = await Promise.all(
    Array.from({ length: 5 }, () =>
      fetch(`${origin}/api/recipient?address=${key}`),
    ),
  );
  assert.deepEqual(
    recipientChecks.map((response) => response.status),
    [503, 503, 503, 503, 503],
  );
  assert.equal(
    solanaReads() - beforeRecipient,
    1,
    "concurrent checks of one destination share one Solana read",
  );
  const https = createPortalServer(
    parseConfig({ ...settings, origin: "https://portal.example" }),
  );
  https.listen(0, "127.0.0.1");
  await once(https, "listening");
  t.after(() => {
    https.closeAllConnections();
    https.close();
  });
  const secure = https.address();
  assert.ok(secure && typeof secure !== "string");
  assert.equal(
    (await fetch(`http://127.0.0.1:${secure.port}/healthz`)).headers.get(
      "strict-transport-security",
    ),
    "max-age=63072000; includeSubDomains",
  );
  assert.equal((await fetch(`${origin}/server/config.ts`)).status, 404);
  assert.equal((await fetch(`${origin}/portal.config.json`)).status, 404);
  assert.throws(() =>
    parseConfig({ ...settings, origin: "http://public.invalid" }),
  );
  assert.throws(() =>
    parseConfig({
      ...settings,
      akash: {
        ...settings.akash,
        rpcUrl: "http://user:secret@localhost:26657",
      },
    }),
  );
});

test("Akash and Solana reads refuse upstream redirects", async (t) => {
  await mkdir(".cache", { recursive: true });
  const dist = await mkdtemp(".cache/portal-redirect-");
  t.after(() => rm(dist, { recursive: true, force: true }));
  await writeFile(join(dist, "index.html"), "<!doctype html>");
  let followed = 0;
  const target = createServer((_request, response) => {
    followed += 1;
    response.setHeader("Content-Type", "application/json");
    response.end('{"jsonrpc":"2.0","id":1,"result":"followed"}');
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetAddress = target.address();
  assert.ok(targetAddress && typeof targetAddress !== "string");
  const redirector = createServer((_request, response) => {
    response.writeHead(307, {
      Location: `http://127.0.0.1:${targetAddress.port}/`,
    });
    response.end();
  });
  redirector.listen(0, "127.0.0.1");
  await once(redirector, "listening");
  t.after(() => {
    for (const upstream of [target, redirector]) {
      upstream.closeAllConnections();
      upstream.close();
    }
  });
  const redirectAddress = redirector.address();
  assert.ok(redirectAddress && typeof redirectAddress !== "string");
  const endpoint = `http://127.0.0.1:${redirectAddress.port}`;
  const program = new web3.PublicKey(idl.address);
  const server = createPortalServer(
    parseConfig({
      origin: "http://127.0.0.1:8080",
      dist,
      akash: {
        rpcUrl: endpoint,
        restUrl: endpoint,
        chainId: "test-chain-1",
        genesisTime: "2026-10-12T15:29:30.455284000Z",
      },
      solana: {
        rpcUrl: endpoint,
        genesisHash: program.toBase58(),
        programId: program.toBase58(),
        mint: web3.PublicKey.findProgramAddressSync(
          [Buffer.from("mint")],
          program,
        )[0].toBase58(),
      },
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const listening = server.address();
  assert.ok(listening && typeof listening !== "string");
  const origin = `http://127.0.0.1:${listening.port}`;
  for (const path of [
    `/api/recipient?address=${program.toBase58()}`,
    "/api/config",
    "/api/status",
  ]) {
    const response = await fetch(`${origin}${path}`);
    assert.equal(response.status, 503, path);
  }
  assert.equal(followed, 0, "a redirect never moves upstream reads elsewhere");
});
