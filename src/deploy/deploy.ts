/**
 * Deploys Cloaked Perps v0 with "paper Hyperliquid": a mock that the keeper feeds with Hyperliquid's real prices and
 * funding, until ElysiumCoreWriter ships. Works on any chain viem can reach (Elysium testnet, or Hardhat's own in
 * tests).
 */
import poseidon from "poseidon-solidity";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { ARTIFACTS, artifact, link } from "./artifacts.ts";
import { MARKETS, type HyperliquidNetwork } from "./markets.ts";
import type { Deployment } from "./types.ts";

export type { Deployment } from "./types.ts";

export interface DeployOptions {
  /**
   * paper (default): MockHyperCore, fed Hyperliquid's prices by the keeper. keeper: KeeperCore on a real account.
   * elysium: ElysiumCore on Kinetiq's read precompile and ElysiumCoreWriter (`elysium` gives their addresses; without
   * them a MockElysium stands in, for local tests).
   */
  coreKind?: "paper" | "keeper" | "elysium";
  elysium?: { reader: Address; writer: Address };
  /** elysium mode: HYPE put in the predeploy's callback escrow (default 0.01). */
  callbackEscrow?: bigint;
  hyperliquid?: HyperliquidNetwork;
  /** keeper mode: who feeds prices and reports fills. */
  keeper?: Address;
  hlAccount?: Address;
  relay?: string;
  /** Test USDC minted and given to the backup fund (default $100,000). */
  fundSeed?: bigint;
}

export async function deployAll(wallet: WalletClient, pub: PublicClient, initialMarks: Record<string, bigint>, opts: DeployOptions = {}): Promise<Deployment> {
  const account = wallet.account!;
  const coreKind = opts.coreKind ?? "paper";
  const network = opts.hyperliquid ?? "mainnet";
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
  let elysium: Deployment["elysium"];
  if (coreKind === "elysium") {
    if (opts.elysium) elysium = { ...opts.elysium, mock: false };
    else {
      const mock = await send(a("MockElysium").bytecode, a("MockElysium").abi);
      elysium = { reader: mock, writer: mock, mock: true };
    }
  }
  const core = coreKind === "paper"
    ? await send(a("MockHyperCore").bytecode, a("MockHyperCore").abi)
    : coreKind === "keeper"
      ? await send(a("KeeperCore").bytecode, a("KeeperCore").abi, [opts.keeper ?? account.address, 180n])
      : await send(a("ElysiumCore").bytecode, a("ElysiumCore").abi, [
        elysium!.reader, elysium!.writer, opts.hlAccount ?? account.address, opts.keeper ?? account.address, 60n,
      ]);
  const verifiers = {
    open: await send(a("OpenVerifier").bytecode),
    own: await send(a("OwnVerifier").bytecode),
    claim: await send(a("ClaimVerifier").bytecode),
    spend: await send(a("SpendVerifier").bytecode),
  };
  const B = a("PerpsBatches");
  const batches = await send(link(B, { PoseidonT3: poseidonT3, PoseidonT5: poseidonT5 }), B.abi, [core]);
  const P = a("CloakPerps");
  const pool = await send(link(P, { PoseidonT3: poseidonT3, PoseidonT5: poseidonT5 }), P.abi, [
    usdc, core, verifiers.open, verifiers.own, verifiers.claim, verifiers.spend, batches,
  ]);
  if (coreKind === "keeper") await call(core, a("KeeperCore").abi, "setPool", [pool]);
  if (coreKind === "elysium") {
    await call(core, a("ElysiumCore").abi, "setPool", [pool]);
    const hash = await wallet.writeContract({ address: core, abi: a("ElysiumCore").abi as never, functionName: "fundCallbacks", args: [] as never, value: opts.callbackEscrow ?? 10n ** 16n, account, chain: wallet.chain });
    await pub.waitForTransactionReceipt({ hash });
  }

  for (const m of MARKETS) {
    const mark = initialMarks[m.coin];
    if (!mark) throw new Error(`no starting price for ${m.coin}`);
    if (coreKind === "paper") await call(core, a("MockHyperCore").abi, "setAsset", [m.asset[network], mark, m.K]);
    if (coreKind === "elysium") {
      await call(core, a("ElysiumCore").abi, "listAsset", [m.asset[network], m.K]);
      if (elysium!.mock) await call(elysium!.reader, a("MockElysium").abi, "setMark", [m.asset[network], mark * 100n]);
    }
    await call(pool, P.abi, "listMarket", [m.id, {
      listed: true, closeOnly: false, asset: m.asset[network], maxLev: m.maxLev, maxLossBps: m.maxLossBps, gapBps: m.gapBps,
      feeBps: m.feeBps, K: m.K, bucketWidth: m.bucketWidth, maxPositionLots: m.maxPositionLots,
      maxOpenLots: m.maxOpenLots, openLots: 0n, fLong: 0n, fShort: 0n, fundingSeen: 0n, seq: 0n,
      bandWidth: m.bandWidth, gapLossBps: m.gapLossBps, netLots: 0n, pendingNet: 0n, strayLots: 0n,
    }]);
  }
  if (coreKind === "keeper") {
    // A first feed, so the pool isn't stale until the keeper starts (only possible while the deployer is the keeper).
    if ((opts.keeper ?? account.address).toLowerCase() === account.address.toLowerCase()) {
      await call(core, a("KeeperCore").abi, "feed", [MARKETS.map((m) => m.asset[network]), MARKETS.map((m) => initialMarks[m.coin]!), MARKETS.map(() => 0n), 0n]);
    }
  }

  // The backup fund starts with test USDC, so the fund rule lets positions open from day one.
  const seed = opts.fundSeed ?? 100_000_000_000n;
  if (seed > 0n) {
    await call(usdc, a("TestUSDC").abi, "mint", [account.address, seed]);
    await call(usdc, a("TestUSDC").abi, "approve", [pool, seed]);
    await call(pool, P.abi, "donate", [seed]);
  }

  const block = await pub.getBlockNumber();
  return {
    chainId: await pub.getChainId(),
    deployedAt: new Date().toISOString(),
    block: block.toString(),
    poseidonT3, poseidonT5, usdc, coreKind, core, elysium, hyperliquid: network, hlAccount: opts.hlAccount, relay: opts.relay,
    verifiers, pool, batches,
    markets: MARKETS.map((m) => ({ id: m.id, coin: m.coin, asset: m.asset[network] })),
    note: coreKind === "elysium"
      ? "Cloaked Perps on Kinetiq's HyperCore read precompile and ElysiumCoreWriter (ElysiumCore), with interfaces as expected before Kinetiq published them. Test USDC anyone may mint. Development proving keys."
      : coreKind === "paper"
      ? "Cloaked Perps with paper Hyperliquid (MockHyperCore fed real prices by the keeper) and a test USDC anyone may mint. Development proving keys. Testnet only."
      : `Cloaked Perps trading Hyperliquid ${network} through KeeperCore (the keeper places the pool's orders with a trade-only agent key, as ElysiumCoreWriter will). Test USDC anyone may mint. Development proving keys. Testnet only.`,
  };
}
