import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { akashComet } from "./upstream";

test("the Akash RPC client binds replies to requests and refuses redirects", async (t) => {
  let reply: (id: unknown) => unknown = () => ({});
  let followed = 0;
  const node = createServer(async (request, response) => {
    if (request.url === "/moved") {
      response.writeHead(307, { Location: "/target" });
      response.end();
      return;
    }
    if (request.url === "/target") followed += 1;
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(reply(JSON.parse(body).id)));
  });
  node.listen(0, "127.0.0.1");
  await once(node, "listening");
  t.after(() => {
    node.closeAllConnections();
    node.close();
  });
  const address = node.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const health = () => akashComet(url, 2_000).health();

  reply = (id) => ({ jsonrpc: "2.0", id, result: {} });
  await health();

  reply = () => ({ jsonrpc: "2.0", id: 7, result: {} });
  await assert.rejects(health(), /unexpected response/);

  reply = (id) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32603, message: "x" },
  });
  await assert.rejects(health(), /-32603/);

  reply = (id) => ({ jsonrpc: "2.0", id, result: {} });
  await assert.rejects(akashComet(`${url}/moved`, 2_000).health());
  assert.equal(followed, 0);
});
