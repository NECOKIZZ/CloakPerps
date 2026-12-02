/**
 * Deploys PoolCustody on HyperEVM testnet: the contract that becomes the pool's Hyperliquid account (SPEC.md section 9).
 *
 *   DEPLOYER_PK=0x... POOL=0x... HL_AGENT=0x... USDC=0x... BRIDGE_ROUTER=0x... npm run deploy:custody
 *
 * - POOL: the Elysium pool (CloakPerps), the only place money leaves to.
 * - HL_AGENT: the keeper's trade-only agent address (not its key). Approvable at once, as the name "keeper".
 * - USDC: USDC's ERC-20 on HyperEVM testnet. CORE_DEPOSIT: Circle's CoreDepositWallet there, if USDC moves into
 *   HyperCore through it (else USDC is sent to its system address, USDC_SYSTEM, default 0x2000…0000).
 * - BRIDGE_ROUTER: the canonical Elysium bridge's gateway router on HyperEVM testnet.
 * - Optional: OPERATOR (who may release USDC to the pool while positions are open; default the deployer),
 *   ADMIN (default the deployer), AGENT_DELAY in seconds (default 2 days), KEEP_BPS (default 1500), USDC_TOKEN
 *   (USDC's HyperCore token index, default 0), WEI_PER_USD6 (default 100: spot USDC has 8 decimals).
 *
 * RPC_URL defaults to HyperEVM testnet (chain 998). Writes deployments/hyperevm-testnet-custody.json.
 *
 * After deploying: send the contract some USDC on HyperEVM and call deposit() (the account exists on HyperCore once it
 * holds funds), then approveAgent("keeper"), then point the keeper's HL_ACCOUNT at the custody address.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther, isAddress, type Address } from "viem";
import { clients } from "../src/deploy/chain.ts";
import { ARTIFACTS, artifact } from "../src/deploy/artifacts.ts";

process.env.RPC_URL ??= "https://rpc.hyperliquid-testnet.xyz/evm";
const { account, pub, wallet } = await clients("DEPLOYER_PK");
const chainId = await pub.getChainId();
if (chainId !== 998 && !process.env.ALLOW_ANY_CHAIN) throw new Error(`chain ${chainId} is not HyperEVM testnet (998)`);

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const addr = (name: string, fallback?: Address): Address => {
  const v = (process.env[name] ?? fallback) as Address | undefined;
  if (!v || !isAddress(v)) throw new Error(`set ${name} to an address`);
  return v;
};
const config = {
  usdc: addr("USDC"),
  usdcToken: BigInt(process.env.USDC_TOKEN ?? 0),
  usdcSystem: addr("USDC_SYSTEM", "0x2000000000000000000000000000000000000000"),
  coreDeposit: addr("CORE_DEPOSIT", ZERO),
  weiPerUsd6: BigInt(process.env.WEI_PER_USD6 ?? 100),
  router: addr("BRIDGE_ROUTER"),
  pool: addr("POOL"),
  agentDelay: BigInt(process.env.AGENT_DELAY ?? 2 * 86_400),
  keepBps: Number(process.env.KEEP_BPS ?? 1500),
  admin: addr("ADMIN", account.address),
  operator: addr("OPERATOR", account.address),
  firstAgent: addr("HL_AGENT"),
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
console.log("next: send it USDC on HyperEVM, call deposit(), then approveAgent(\"keeper\"), then set the keeper's HL_ACCOUNT to it");
