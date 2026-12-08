import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { PortalConfig } from "./config";
import { createFaucet } from "./faucet";
import {
  assertOrigin,
  extensionOrigins,
  logFailure,
  proxyRequest,
  readJson,
} from "./proxy";
import {
  ApiFailure,
  bridgeConfig,
  bridgeQuota,
  bridgeReceipt,
  receiptLookup,
  recipientAddress,
  recipientCheck,
  walletHistoryAddress,
  walletTransfers,
} from "./receipts";
import { portalStatus } from "./status";

const contentTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript"],
  [".css", "text/css"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".woff2", "font/woff2"],
  [".ico", "image/x-icon"],
  [".json", "application/json"],
]);

// Only origin-form targets on the configured origin are routed. A target such as
// "//host/" or "/\\host/" would otherwise parse as another host and serve the app
// at a path that browser code can read as a different origin.
function requestUrl(target: string | undefined, origin: string) {
  try {
    const url = new URL(target ?? "/", origin);
    if (target?.startsWith("/") && url.origin === origin) return url;
  } catch {
    /* Rejected below. */
  }
  throw new ApiFailure(400, "Invalid request target");
}

// Concurrent and closely spaced reads of one key share one upstream read. Failures
// are not kept, and at most limit keys are held.
function sharedBy<T>(
  ttlMs: number,
  limit: number,
  run: (key: string) => Promise<T>,
) {
  const entries = new Map<string, { expires: number; value: Promise<T> }>();
  return (key: string) => {
    const now = Date.now();
    const cached = entries.get(key);
    if (cached && cached.expires > now) return cached.value;
    entries.delete(key);
    const oldest = entries.keys().next();
    if (entries.size >= limit && !oldest.done) entries.delete(oldest.value);
    const current = { expires: now + ttlMs, value: run(key) };
    entries.set(key, current);
    current.value.catch(() => {
      if (entries.get(key) === current) entries.delete(key);
    });
    return current.value;
  };
}

// The global network view. Clients accept a configuration up to 60 s old.
function shared<T>(ttlMs: number, run: () => Promise<T>) {
  const read = sharedBy(ttlMs, 1, run);
  return () => read("");
}

function assetPath(pathname: string) {
  if (pathname === "/") return "index.html";
  try {
    return decodeURIComponent(pathname).slice(1);
  } catch {
    throw new ApiFailure(400, "Invalid request path");
  }
}

export function createPortalServer(config: PortalConfig) {
  const tokens = resolve(config.dist, "token") + sep;
  // dist does not change while the server runs; responses share one copy of each file.
  const files = new Map<string, Buffer>();
  const webOrigins = new Set([config.origin, ...config.allowedOrigins]);
  const proxyOrigins = new Set([
    ...webOrigins,
    ...extensionOrigins(config.extensionOrigins),
  ]);
  const fund = createFaucet(config);
  const network = shared(5_000, () => bridgeConfig(config));
  const status = shared(5_000, async () =>
    portalStatus(config, await network()),
  );
  const recipients = sharedBy(5_000, 1_000, (address) =>
    recipientCheck(config, address),
  );
  const server = createServer(async (request, response) => {
    // Aborts upstream work once the response finishes or the client disconnects.
    const closed = new AbortController();
    response.once("close", () => closed.abort());
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "font-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self' https://relay.walletconnect.com https://relay.walletconnect.org wss://relay.walletconnect.com wss://relay.walletconnect.org https://verify.walletconnect.com https://verify.walletconnect.org https://pulse.walletconnect.org https://echo.walletconnect.com ws://localhost:*",
        "frame-src 'self' https://verify.walletconnect.com https://verify.walletconnect.org",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join("; "),
    );
    response.setHeader(
      "Cross-Origin-Opener-Policy",
      "same-origin-allow-popups",
    );
    response.setHeader("X-Frame-Options", "DENY");
    if (config.origin.startsWith("https:"))
      response.setHeader(
        "Strict-Transport-Security",
        "max-age=63072000; includeSubDomains",
      );
    try {
      const url = requestUrl(request.url, config.origin);
      // Liveness for load balancers: the process is up with a valid config. It never calls a
      // chain, so an upstream outage cannot take every origin out of rotation at once
      // (/api/status reports chain reachability).
      if (
        url.pathname === "/healthz" &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        response.setHeader("Content-Type", "application/json");
        response.end(request.method === "HEAD" ? undefined : '{"ok":true}');
        return;
      }
      if (
        url.pathname === "/rpc/akash" ||
        url.pathname === "/rpc/akash/status" ||
        url.pathname.startsWith("/rest/akash/")
      ) {
        await proxyRequest(request, response, url, {
          akashRpc: config.akash.rpcUrl,
          akashRest: config.akash.restUrl,
          allowedOrigins: proxyOrigins,
          closed: closed.signal,
        });
        return;
      }
      if (
        request.method === "GET" &&
        !url.search &&
        !url.pathname.startsWith("/api/")
      ) {
        const relative = assetPath(url.pathname);
        const asset = resolve(config.dist, relative);
        const contentType = contentTypes.get(extname(asset));
        if (
          asset.startsWith(config.dist + sep) &&
          !relative.includes("\0") &&
          contentType
        ) {
          try {
            let body = files.get(asset);
            if (!body) {
              body = await readFile(asset);
              files.set(asset, body);
            }
            if (asset.startsWith(tokens))
              response.setHeader("Access-Control-Allow-Origin", "*");
            // Chunk names carry a content hash, so a chunk never changes.
            if (/^chunks\/[^/]+-[\w-]{8}\.js$/.test(relative))
              response.setHeader(
                "Cache-Control",
                "public, max-age=31536000, immutable",
              );
            response.setHeader("Content-Type", contentType);
            response.end(body);
            return;
          } catch (error) {
            if (!(
              error instanceof Error &&
              "code" in error &&
              error.code === "ENOENT"
            ))
              throw error;
          }
        }
      }
      // The app calls /api/* from its own origin. Browsers label requests another site
      // makes, so a third-party page cannot make its visitors run these upstream reads.
      if (url.pathname.startsWith("/api/")) {
        const site = request.headers["sec-fetch-site"];
        if (site === "cross-site" || site === "same-site")
          throw new ApiFailure(400, "This request origin is not allowed");
        assertOrigin(request.headers.origin, webOrigins);
      }
      let value: unknown;
      if (request.method === "GET" && request.url === "/api/status")
        value = await status();
      else if (request.method === "GET" && request.url === "/api/config")
        value = await network();
      else if (request.method === "GET" && url.pathname === "/api/quota")
        value = await bridgeQuota(
          config,
          url.search ? walletHistoryAddress(url.searchParams) : null,
        );
      else if (request.method === "GET" && url.pathname === "/api/receipt")
        value = await bridgeReceipt(receiptLookup(url.searchParams), config);
      else if (request.method === "GET" && url.pathname === "/api/recipient")
        value = await recipients(recipientAddress(url.searchParams));
      else if (request.method === "GET" && url.pathname === "/api/transfers")
        value = await walletTransfers(
          walletHistoryAddress(url.searchParams),
          config,
          AbortSignal.any([closed.signal, AbortSignal.timeout(25_000)]),
        );
      else if (request.method === "POST" && request.url === "/api/faucet") {
        assertOrigin(request.headers.origin, webOrigins);
        value = await fund(await readJson(request, 2048));
      }
      response.setHeader("Content-Type", "application/json");
      if (value === undefined) {
        response.statusCode = 404;
        response.end('{"error":"not found"}');
      } else {
        const encoded = JSON.stringify(value, (_, item: unknown) =>
          typeof item === "bigint" ? item.toString() : item,
        );
        assert.ok(
          Buffer.byteLength(encoded) <= 2 * 1024 * 1024,
          "API response exceeds size bound",
        );
        response.end(encoded);
      }
    } catch (error) {
      const faucet = request.url === "/api/faucet";
      response.statusCode =
        error instanceof ApiFailure ? error.status : faucet ? 400 : 503;
      if (!(error instanceof ApiFailure) && !closed.signal.aborted)
        logFailure("portal-request-failed", error, {
          method: request.method ?? "",
          path: (request.url ?? "").split("?", 1)[0].slice(0, 200),
          status: response.statusCode,
        });
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          error:
            error instanceof ApiFailure
              ? error.message
              : faucet
                ? "Faucet request failed. Check the address and daily allowance, then check the wallet before retrying."
                : "Network verification is temporarily unavailable. Try again shortly.",
        }),
      );
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  // A peer that stops reading cannot hold a response open indefinitely.
  server.timeout = 120_000;
  return server;
}
