import { Comet38Client, type RpcClient } from "@cosmjs/tendermint-rpc";

type RpcRequest = Parameters<RpcClient["execute"]>[0];
type RpcSuccess = Awaited<ReturnType<RpcClient["execute"]>>;

// Upstream requests stay on the configured URL, as in the browser proxy: a redirect
// is an error, so an upstream reply cannot send portal requests to another host.
export function upstreamFetch(timeoutMs: number): typeof fetch {
  return (input, init) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
}

// Replaces cosmjs's HttpClient, which follows redirects and accepts a reply to any
// request ID.
class AkashRpc implements RpcClient {
  private readonly post: typeof fetch;

  constructor(
    private readonly url: string,
    timeoutMs: number,
  ) {
    this.post = upstreamFetch(timeoutMs);
  }

  disconnect() {}

  async execute(request: RpcRequest): Promise<RpcSuccess> {
    const response = await this.post(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (response.status >= 400)
      throw new Error(`Bad status on response: ${response.status}`);
    const reply: unknown = await response.json();
    if (
      typeof reply !== "object" ||
      reply === null ||
      !("jsonrpc" in reply) ||
      reply.jsonrpc !== "2.0" ||
      !("id" in reply) ||
      reply.id !== request.id
    )
      throw new Error("Akash RPC returned an unexpected response");
    if ("error" in reply) throw new Error(JSON.stringify(reply.error));
    if (!("result" in reply))
      throw new Error("Akash RPC returned an unexpected response");
    return { jsonrpc: "2.0", id: request.id, result: reply.result };
  }
}

export function akashComet(url: string, timeoutMs: number) {
  return Comet38Client.create(new AkashRpc(url, timeoutMs));
}
