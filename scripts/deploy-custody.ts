/**
 * Deploys PoolCustody on HyperEVM testnet: the contract that becomes the pool's Hyperliquid account (SPEC.md section 9).
 *
 *   npm run deploy:custody            (with TESTNET_PK in .env, after npm run deploy and npm run probe:hyperevm)
 *
 * The one testnet wallet deploys it and is its admin, its operator and its first trade-only agent ("keeper").
 * - POOL: the Elysium pool, the only place money leaves to (default: deployments/elysium-testnet.json's pool).
 * - USDC and BRIDGE_ROUTER default to what npm run probe:hyperevm found (deployments/hyperevm-testnet-probe.json):
 *   USDC on HyperEVM testnet, and the canonical Elysium bridge's router there.
 * - CORE_DEPOSIT: Circle's CoreDepositWallet, if USDC moves into HyperCore through it (default the probe's: on
 *   testnet it does); else USDC goes to its system address, USDC_SYSTEM (default the probe's, else 0x2000…0000).
 * - Optional overrides: HL_AGENT, ADMIN, OPERATOR (default the wallet), AGENT_DELAY in seconds (default 2 days),
 *   KEEP_BPS (default 1500), USDC_TOKEN (default the probe's, else 0), WEI_PER_USD6 (default the probe's, else 100).
 *
 * RPC_URL defaults to HyperEVM testnet (chain 998). Writes deployments/hyperevm-testnet-custody.json.
 *
 * After deploying: npm run trial:custody (the account exists on HyperCore once it holds funds), then redeploy the pool
 * with HL_ACCOUNT set to the custody address.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther, isAddress, type Address } from "viem";
import { clients } from "../src/deploy/chain.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";

const { account, pub, wallet } = await clients("DEPLOYER_PK", process.env.RPC_URL ?? "https://rpc.hyperliquid-testnet.xyz/evm");
const chainId = await pub.getChainId();
if (chainId !== 998 && !process.env.ALLOW_ANY_CHAIN) throw new Error(`chain ${chainId} is not HyperEVM testnet (998)`);

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const record = (f: string) => {
  const p = join(import.meta.dirname, "..", "deployments", f);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
};
const probe = record("hyperevm-testnet-probe.json");
const elysium = record("elysium-testnet.json");
const addr = (name: string, fallback?: Address): Address => {
  const v = (process.env[name] ?? fallback) as Address | undefined;
  if (!v || !isAddress(v)) throw new Error(`set ${name} to an address`);
  return v;
};
const config = {
  usdc: addr("USDC", probe.hyperEvm?.usdc),
  usdcToken: BigInt(process.env.USDC_TOKEN ?? probe.hyperCore?.usdcToken ?? 0),
  usdcSystem: addr("USDC_SYSTEM", probe.hyperCore?.usdcSystem ?? "0x2000000000000000000000000000000000000000"),
  coreDeposit: addr("CORE_DEPOSIT", probe.hyperCore?.coreDeposit ?? ZERO),
  weiPerUsd6: BigInt(process.env.WEI_PER_USD6 ?? probe.hyperCore?.weiPerUsd6 ?? 100),
  router: addr("BRIDGE_ROUTER", probe.hyperEvm?.router),
  pool: addr("POOL", elysium.pool),
  agentDelay: BigInt(process.env.AGENT_DELAY ?? 2 * 86_400),
  keepBps: Number(process.env.KEEP_BPS ?? 1500),
  admin: addr("ADMIN", account.address),
  operator: addr("OPERATOR", account.address),
  firstAgent: addr("HL_AGENT", account.address),
  firstAgentName: "keeper",
};
console.log(`deployer ${account.address}, ${formatEther(await pub.getBalance({ address: account.address }))} HYPE on chain ${chainId}`);
console.log(config);

const a = artifact(ARTIFACTS.PoolCustody);
const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args: [config] });
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`deploy failed: ${hash}`);
const custody = receipt.contractAddress;

const dir = join(import.meta.dirname, "..", "deployments");
mkdirSync(dir, { recursive: true });
const file = join(dir, chainId === 998 ? "hyperevm-testnet-custody.json" : `custody-chain-${chainId}.json`);
const out = { chainId, custody, block: Number(receipt.blockNumber), ...Object.fromEntries(Object.entries(config).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) };
writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
console.log(`custody ${custody} (gas ${receipt.gasUsed})\nwrote ${file}`);
console.log("next: npm run trial:custody (1 USDC in, the agent approved, a little back out to the pool)");
