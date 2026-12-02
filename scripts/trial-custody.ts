/**
 * A small live trial of PoolCustody on testnet, checking each thing we can only learn on the real chains. About 2 USDC.
 *
 *   npm run trial:custody            (with TESTNET_PK in .env, after npm run deploy:custody)
 *
 * The testnet wallet needs a little HYPE and AMOUNT + 1 USDC (default 2) on HyperEVM testnet. Each step waits for its
 * result and stops with a plain answer if it doesn't come:
 *   1. deposit: USDC into the custody contract's HyperCore account (through Circle's CoreDepositWallet on testnet).
 *      Learns: the route in, and that a contract's HyperCore account is created by it.
 *   2. approveAgent("keeper"): HyperCore lists the testnet wallet as the contract's agent.
 *      Learns: HyperCore accepts an agent approval sent by a contract, naming an address that's a user itself.
 *   3. an order signed by the agent for the contract's account, priced so it can't fill.
 *      Learns: the agent really trades the account (a wrong signer is refused with a different error).
 *   4. release(1 USDC): the USDC comes back to the contract on HyperEVM.
 *      Learns: the route out (perp to spot, spot to the system address).
 *   5. bridgeOut: the USDC reaches the pool on Elysium (SKIP_BRIDGE=1 to stop before). Can take 15 minutes or more.
 *      Learns: the canonical bridge carries it, with the fee worked out here.
 *
 * Writes deployments/hyperevm-testnet-trial.json with what each step found.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { clients, elysiumTestnet, testnetKey } from "../src/deploy/chain.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";
import { Hyperliquid, hlCloid } from "../src/keeper/hyperliquid.ts";
import { MARKETS } from "../src/deploy/markets.ts";

const DIR = join(import.meta.dirname, "..", "deployments");
const custodyDep = JSON.parse(readFileSync(join(DIR, "hyperevm-testnet-custody.json"), "utf8"));
const probe = JSON.parse(readFileSync(join(DIR, "hyperevm-testnet-probe.json"), "utf8"));
const custody = custodyDep.custody as Address;
const usdc = custodyDep.usdc as Address;
const pool = custodyDep.pool as Address;
const amount = BigInt(Math.round(Number(process.env.AMOUNT ?? 2) * 1e6));

const { account, pub, wallet } = await clients("DEPLOYER_PK", process.env.RPC_URL ?? "https://rpc.hyperliquid-testnet.xyz/evm");
const ely = createPublicClient({ chain: elysiumTestnet, transport: http() });
const hl = new Hyperliquid("testnet", custody, testnetKey("KEEPER_PK"));
const CUSTODY = artifact(ARTIFACTS.PoolCustody).abi;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const found: Record<string, unknown> = { custody, at: new Date().toISOString() };
const save = () => writeFileSync(join(DIR, "hyperevm-testnet-trial.json"), JSON.stringify(found, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function send(functionName: string, args: unknown[] = [], value?: bigint) {
  const hash = await wallet.writeContract({ address: custody, abi: CUSTODY, functionName, args, value } as never);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
  return hash;
}

/** Polls `get` until `ok`, up to `seconds`; the last value either way. */
async function until<T>(what: string, get: () => Promise<T>, ok: (v: T) => boolean, seconds = 90): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let v = await get();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 3000));
    v = await get().catch(() => v);
  }
  if (!ok(v)) {
    found.stoppedAt = what;
    save();
    throw new Error(`${what}: no result after ${seconds}s (last: ${JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x))})`);
  }
  return v;
}

const coreValue = async () => {
  const [perp, spot] = await Promise.all([
    hl.info.clearinghouseState({ user: custody }),
    hl.info.spotClearinghouseState({ user: custody }),
  ]);
  const spotUsdc = Number(spot.balances.find((b) => b.coin === "USDC")?.total ?? 0);
  return Number(perp.marginSummary.accountValue) + spotUsdc;
};

log(`wallet ${account.address}; custody ${custody}; ${Number(amount) / 1e6} USDC`);
const have = (await pub.readContract({ address: usdc, abi: ERC20, functionName: "balanceOf", args: [account.address] })) as bigint;
if (have < amount) throw new Error(`the wallet holds ${Number(have) / 1e6} USDC on HyperEVM testnet; it needs ${Number(amount) / 1e6}`);

// 1. In.
const before = await coreValue().catch(() => 0);
const tx = await wallet.writeContract({ address: usdc, abi: ERC20, functionName: "transfer", args: [custody, amount] });
await pub.waitForTransactionReceipt({ hash: tx });
await send("deposit");
const value = await until("deposit into HyperCore", coreValue, (v) => v >= before + Number(amount) / 1e6 - 0.01);
found.deposit = { ok: true, route: probe.hyperCore?.coreDeposit ? "CoreDepositWallet" : "system address", accountValue: value };
log(`1. deposit landed: the account holds $${value}`);
save();

// 2. Agent.
await send("approveAgent", ["keeper"]);
const agents = await until("agent approval", () => hl.info.extraAgents({ user: custody }),
  (a) => a.some((x) => x.address.toLowerCase() === account.address.toLowerCase()));
found.agent = { ok: true, agents };
log(`2. HyperCore lists ${account.address} as the contract's agent`);
save();

// 3. The agent trades the account: an IOC buy far under the market, which can't fill.
const quote = (await hl.prices()).BTC!;
const btc = MARKETS.find((m) => m.coin === "BTC")!.asset.testnet;
const fill = await hl.place({ asset: btc, isBuy: true, coins: 0.001, limitPx: Math.round(quote.markPx * 0.5), cloid: hlCloid(custody, BigInt(Date.now())) });
found.agentOrder = { ok: true, fill };
log(`3. an order signed by the agent for the contract's account was accepted (filled ${fill.size}, as expected for a price that can't fill)`);
save();

// 4. Out to HyperEVM.
const one = 1_000_000n;
const evmBefore = (await pub.readContract({ address: usdc, abi: ERC20, functionName: "balanceOf", args: [custody] })) as bigint;
await send("release", [one]);
const evmAfter = await until("release back to HyperEVM",
  () => pub.readContract({ address: usdc, abi: ERC20, functionName: "balanceOf", args: [custody] }) as Promise<bigint>, (b) => b >= evmBefore + one);
found.release = { ok: true, custodyUsdcOnHyperEvm: evmAfter };
log(`4. 1 USDC came back to the contract on HyperEVM`);
save();

// 5. To the pool on Elysium.
if (process.env.SKIP_BRIDGE) {
  log("5. skipped (SKIP_BRIDGE)");
} else {
  const inbox = probe.hyperEvm.inbox as Address;
  const baseFee = (await pub.getBlock()).baseFeePerGas ?? (await pub.getGasPrice());
  const submission = (await pub.readContract({
    address: inbox, abi: parseAbi(["function calculateRetryableSubmissionFee(uint256,uint256) view returns (uint256)"]),
    functionName: "calculateRetryableSubmissionFee", args: [2_000n, baseFee],
  })) as bigint;
  const maxSubmissionCost = submission * 3n;
  const maxGas = 400_000n;
  const gasPriceBid = (await ely.getGasPrice()) * 2n;
  const fee = maxSubmissionCost + maxGas * gasPriceBid;
  const elyUsdc = probe.elysium.usdc as Address;
  const poolBefore = (await ely.readContract({ address: elyUsdc, abi: ERC20, functionName: "balanceOf", args: [pool] })) as bigint;
  const hash = await send("bridgeOut", [maxGas, gasPriceBid, maxSubmissionCost], fee);
  found.bridge = { sent: hash, fee, maxSubmissionCost, maxGas, gasPriceBid };
  save();
  log(`5. bridged (${hash}); waiting for it on Elysium (often 10 to 15 minutes)`);
  const poolAfter = await until("the bridge to Elysium",
    () => ely.readContract({ address: elyUsdc, abi: ERC20, functionName: "balanceOf", args: [pool] }) as Promise<bigint>,
    (b) => b >= poolBefore + one, 45 * 60);
  found.bridge = { ...(found.bridge as object), ok: true, poolUsdcOnElysium: poolAfter };
  log(`5. the pool holds ${Number(poolAfter) / 1e6} Elysium USDC`);
}
found.done = true;
save();
log("trial done: deployments/hyperevm-testnet-trial.json");
