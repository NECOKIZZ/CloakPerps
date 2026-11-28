/**
 * The relay: private actions reach the chain from the relayer's address, never the trader's wallet (as Cloak's relay
 * does). A trader posts the call's data; the relay checks it's one of the pool's four private actions, that it would
 * succeed (so the relayer only pays gas for valid proofs), and sends it.
 *
 *   POST /relay  {"data": "0x..."}  ->  {"hash": "0x..."}
 *   GET  /health                    ->  {"ok": true, ...}
 *
 * On testnet the relayer pays the gas. On mainnet a relay fee would come out of the note being spent.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { decodeFunctionData, type Hex, type PublicClient, type WalletClient } from "viem";
import { ARTIFACTS, artifact } from "../deploy/artifacts.ts";
import type { Deployment } from "../deploy/types.ts";

const POOL = artifact(ARTIFACTS.CloakPerps).abi;
export const RELAYED = new Set(["open", "requestClose", "claim", "spend"]);
const PER_MINUTE = 30;
const MAX_BODY = 64 * 1024;

export function startRelay(wallet: WalletClient, pub: PublicClient, dep: Deployment, port: number) {
  const seen = new Map<string, number[]>();
  const limited = (ip: string) => {
    const now = Date.now();
    const recent = (seen.get(ip) ?? []).filter((t) => now - t < 60_000);
    recent.push(now);
    seen.set(ip, recent);
    return recent.length > PER_MINUTE;
  };
  const reply = (res: ServerResponse, status: number, body: object) => {
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, GET, OPTIONS" });
    res.end(JSON.stringify(body));
  };
  const read = (req: IncomingMessage) => new Promise<string>((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > MAX_BODY) reject(new Error("too large")); });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });

  const server = createServer(async (req, res) => {
    if (req.method === "OPTIONS") return reply(res, 204, {});
    if (req.method === "GET" && req.url === "/health") return reply(res, 200, { ok: true, pool: dep.pool, relayer: wallet.account!.address });
    if (req.method !== "POST" || req.url !== "/relay") return reply(res, 404, { error: "not found" });
    const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
    if (limited(ip)) return reply(res, 429, { error: "too many requests: wait a minute" });
    try {
      const { data } = JSON.parse(await read(req)) as { data: Hex };
      if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data)) return reply(res, 400, { error: "data must be hex calldata" });
      const { functionName } = decodeFunctionData({ abi: POOL, data });
      if (!RELAYED.has(functionName)) return reply(res, 400, { error: `${functionName} isn't relayed: only the pool's private actions are` });
      try {
        await pub.call({ account: wallet.account!, to: dep.pool, data });
      } catch (e) {
        return reply(res, 400, { error: `would fail: ${((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]}` });
      }
      const hash = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to: dep.pool, data });
      return reply(res, 200, { hash });
    } catch (e) {
      return reply(res, 400, { error: (e as Error).message.split("\n")[0] });
    }
  });
  server.listen(port);
  return server;
}

/** The client side: posts calldata to a relay and returns the transaction hash. */
export function relayClient(url: string) {
  return async (data: Hex): Promise<Hex> => {
    const r = await fetch(`${url.replace(/\/$/, "")}/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data }) });
    const j = (await r.json()) as { hash?: Hex; error?: string };
    if (!r.ok || !j.hash) throw new Error(j.error ?? `relay: HTTP ${r.status}`);
    return j.hash;
  };
}
