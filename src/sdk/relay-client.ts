import type { Hex } from "viem";

/** Posts a private action's calldata to a relay (src/keeper/relay.ts) and returns the transaction hash. */
export function relayClient(url: string) {
  return async (data: Hex): Promise<Hex> => {
    const r = await fetch(`${url.replace(/\/$/, "")}/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data }) });
    const j = (await r.json()) as { hash?: Hex; error?: string };
    if (!r.ok || !j.hash) throw new Error(j.error ?? `relay: HTTP ${r.status}`);
    return j.hash;
  };
}
