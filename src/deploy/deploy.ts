/**
 * Deploys Cloaked Perps v0 with "paper Hyperliquid": a mock that the keeper feeds with Hyperliquid's real prices and
 * funding, until ElysiumCoreWriter ships. Works on any chain viem can reach (Elysium testnet, or Hardhat's own in
 * tests).
 */
import poseidon from "poseidon-solidity";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact, link } from "./artifacts.ts";
import { MARKETS } from "./markets.ts";

export interface Deployment {
  chainId: number;
  deployedAt: string;
  block: string;
  poseidonT3: Address;
  poseidonT5: Address;
  usdc: Address;
  core: Address;
  verifiers: { open: Address; own: Address; claim: Address; spend: Address };
  pool: Address;
  markets: { id: number; coin: string; asset: number }[];
  note: string;
}

export async function deployAll(wallet: WalletClient, pub: PublicClient, initialMarks: Record<string, bigint>): Promise<Deployment> {
  const account = wallet.account!;
  const send = async (bytecode: Hex, abi: readonly unknown[] = [], args: unknown[] = []) => {
    const hash = await wallet.deployContract({ abi: abi as never, bytecode, args: args as never, account, chain: wallet.chain });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed: ${hash}`);
    return r.contractAddress;
  };
  const call = async (address: Address, abi: readonly unknown[], functionName: string, args: unknown[]) => {
    const hash = await wallet.writeContract({ address, abi: abi as never, functionName, args: args as never, account, chain: wallet.chain });
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} failed: ${hash}`);
  };

  // Poseidon from poseidon-solidity's fixed bytecode: the same code the circuits' hash was checked against.
  const poseidonT3 = await send(poseidon.PoseidonT3.bytecode as Hex);
  const poseidonT5 = await send(poseidon.PoseidonT5.bytecode as Hex);
  const a = (k: keyof typeof ARTIFACTS) => artifact(ARTIFACTS[k]);
  const usdc = await send(a("TestUSDC").bytecode, a("TestUSDC").abi);
  const core = await send(a("MockHyperCore").bytecode, a("MockHyperCore").abi);
  const verifiers = {
    open: await send(a("OpenVerifier").bytecode),
    own: await send(a("OwnVerifier").bytecode),
    claim: await send(a("ClaimVerifier").bytecode),
    spend: await send(a("SpendVerifier").bytecode),
  };
  const P = a("CloakPerps");
  const pool = await send(link(P, { PoseidonT3: poseidonT3, PoseidonT5: poseidonT5 }), P.abi, [
    usdc, core, verifiers.open, verifiers.own, verifiers.claim, verifiers.spend,
  ]);

  const coreAbi = a("MockHyperCore").abi;
  for (const m of MARKETS) {
    const mark = initialMarks[m.coin];
    if (!mark) throw new Error(`no starting price for ${m.coin}`);
    await call(core, coreAbi, "setAsset", [m.asset, mark, m.K]);
    await call(pool, P.abi, "listMarket", [m.id, {
      listed: true, closeOnly: false, asset: m.asset, maxLev: m.maxLev, maxLossBps: m.maxLossBps, gapBps: m.gapBps,
      feeBps: m.feeBps, K: m.K, bucketWidth: m.bucketWidth, maxPositionLots: m.maxPositionLots,
      maxOpenLots: m.maxOpenLots, openLots: 0n, fLong: 0n, fShort: 0n, fundingSeen: 0n, seq: 0n,
    }]);
  }
  const block = await pub.getBlockNumber();
  return {
    chainId: await pub.getChainId(),
    deployedAt: new Date().toISOString(),
    block: block.toString(),
    poseidonT3, poseidonT5, usdc, core, verifiers, pool,
    markets: MARKETS.map(({ id, coin, asset }) => ({ id, coin, asset })),
    note: "Cloaked Perps v0 with paper Hyperliquid (MockHyperCore fed real prices by the keeper) and a test USDC anyone may mint. Development proving keys. Testnet only.",
  };
}
