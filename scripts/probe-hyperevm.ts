/**
 * Finds out, from the chains themselves, what the custody contract needs on testnet. Read-only, no key.
 *
 *   npm run probe:hyperevm
 *
 * 1. Elysium testnet: its USDC was bridged from HyperEVM over the canonical bridge, so the token names its own gateway,
 *    and the gateway names its counterpart and router on HyperEVM.
 * 2. HyperEVM testnet: USDC's symbol and decimals, the router pointing at that gateway, CoreWriter's code, and a read
 *    precompile answering.
 * 3. HyperCore (Hyperliquid testnet's API): USDC's token index, its spot decimals (so spot units per usd6), its system
 *    address, and the route in: linked directly (a transfer to the system address) or through Circle's
 *    CoreDepositWallet (HyperCore links USDC to it; its token() is USDC; it has deposit(uint256,uint32)).
 *
 * Writes deployments/hyperevm-testnet-probe.json, which npm run deploy:custody reads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { createPublicClient, getAddress, http, parseAbi, toFunctionSelector, type Address } from "viem";
import { elysiumTestnet, hyperEvmTestnet } from "../src/deploy/chain.ts";

/** Elysium testnet's USDC, bridged from HyperEVM (as Cloak's SDK records it). */
const ELYSIUM_USDC = (process.env.ELYSIUM_USDC ?? "0x7D29d8047B905000459c0E80c34a26CeedcB47b2") as Address;

const ely = createPublicClient({ chain: elysiumTestnet, transport: http() });
const evm = createPublicClient({ chain: hyperEvmTestnet, transport: http() });
const read = <T>(c: { readContract: (a: never) => Promise<unknown> }, address: Address, sig: string, args: unknown[] = []) =>
  c.readContract({ address, abi: parseAbi([sig]), functionName: sig.split(" ")[1]!.split("(")[0]!, args } as never) as Promise<T>;
const checks: { what: string; ok: boolean; detail: string }[] = [];
const check = (what: string, ok: boolean, detail = "") => {
  checks.push({ what, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
};

// 1. Elysium: the bridged token names the route.
const usdc = await read<Address>(ely, ELYSIUM_USDC, "function l1Address() view returns (address)");
const childGateway = await read<Address>(ely, ELYSIUM_USDC, "function l2Gateway() view returns (address)");
const parentGateway = await read<Address>(ely, childGateway, "function counterpartGateway() view returns (address)");
const childRouter = await read<Address>(ely, childGateway, "function router() view returns (address)");
const router = await read<Address>(ely, childRouter, "function counterpartGateway() view returns (address)");
check("Elysium USDC names its HyperEVM token and gateway", true, `token ${usdc}, gateway ${parentGateway}, router ${router}`);

// 2. HyperEVM.
check("HyperEVM testnet is chain 998", (await evm.getChainId()) === 998);
const symbol = await read<string>(evm, usdc, "function symbol() view returns (string)");
const decimals = await read<number>(evm, usdc, "function decimals() view returns (uint8)");
check("USDC on HyperEVM is a 6-decimal USDC", symbol === "USDC" && decimals === 6, `${symbol}, ${decimals} decimals`);
const routed = await read<Address>(evm, router, "function getGateway(address) view returns (address)", [usdc]);
check("the HyperEVM router sends USDC through that gateway", getAddress(routed) === getAddress(parentGateway), routed);
const inbox = await read<Address>(evm, router, "function inbox() view returns (address)").catch(() => null);
check("the router names the bridge's inbox (for retryable fees)", !!inbox, String(inbox));
const writerCode = await evm.getCode({ address: "0x3333333333333333333333333333333333333333" });
check("CoreWriter is deployed", !!writerCode && writerCode.length > 2, `${((writerCode?.length ?? 2) - 2) / 2} bytes`);
const summary = await evm.call({ to: "0x000000000000000000000000000000000000080F", data: `0x${"0".repeat(64)}${router.slice(2).toLowerCase().padStart(64, "0")}` }).catch(() => null);
check("the margin summary precompile answers", !!summary?.data && summary.data.length >= 2 + 4 * 64);

// 3. HyperCore.
let hyperCore: Record<string, unknown> = {};
try {
  const meta = await new InfoClient({ transport: new HttpTransport({ isTestnet: true }) }).spotMeta();
  const t = meta.tokens.find((x) => x.name === "USDC");
  if (!t) throw new Error("no USDC token in spotMeta");
  const linked = t.evmContract?.address ? getAddress(t.evmContract.address) === getAddress(usdc) : false;
  const usdcSystem = getAddress(`0x20${t.index.toString(16).padStart(38, "0")}`);
  const weiPerUsd6 = 10 ** (t.weiDecimals - 6);
  check("HyperCore's USDC", true, `token ${t.index}, ${t.weiDecimals} spot decimals (${weiPerUsd6} per usd6), system address ${usdcSystem}`);
  // Circle's USDC: HyperCore links USDC to Circle's CoreDepositWallet (a proxy whose token() is USDC), and deposits go
  // through its deposit(uint256 amount, uint32 destinationDex). Otherwise USDC is linked directly and deposits are a
  // transfer to the system address.
  let coreDeposit: Address | null = null;
  if (!linked && t.evmContract?.address) {
    const wallet = getAddress(t.evmContract.address);
    const token = await read<Address>(evm, wallet, "function token() view returns (address)").catch(() => null);
    const impl = await evm.getStorageAt({ address: wallet, slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" });
    const code = (await evm.getCode({ address: impl && BigInt(impl) ? getAddress(`0x${impl.slice(-40)}`) : wallet }))?.toLowerCase() ?? "";
    const hasDeposit = code.includes("63" + toFunctionSelector("deposit(uint256,uint32)").slice(2));
    if (token && getAddress(token) === getAddress(usdc) && hasDeposit) coreDeposit = wallet;
  }
  hyperCore = { usdcToken: t.index, weiDecimals: t.weiDecimals, weiPerUsd6, usdcSystem, evmContract: t.evmContract, linked, coreDeposit };
  check("USDC has a route into HyperCore", linked || !!coreDeposit,
    linked ? "linked directly: deposits go to the system address"
      : coreDeposit ? `through Circle's CoreDepositWallet ${coreDeposit} (deposit(uint256,uint32), token() is this USDC)`
      : `linked to ${t.evmContract?.address ?? "nothing"}, which isn't a CoreDepositWallet for this USDC`);
} catch (e) {
  check("Hyperliquid testnet's API (spotMeta)", false, (e as Error).message.split("\n")[0]!);
}

const out = {
  probedAt: new Date().toISOString(),
  elysium: { usdc: ELYSIUM_USDC, gateway: childGateway, router: childRouter },
  hyperEvm: { usdc, gateway: parentGateway, router, inbox },
  hyperCore,
  checks,
};
const dir = join(import.meta.dirname, "..", "deployments");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "hyperevm-testnet-probe.json"), JSON.stringify(out, null, 2) + "\n");
console.log(`wrote deployments/hyperevm-testnet-probe.json (${checks.filter((c) => !c.ok).length} failed)`);
