/**
 * The trading page end to end in a real browser:
 *
 *   npm run test:ui
 *
 * Starts a local chain (Hardhat), deploys Cloaked Perps on it in keeper mode (KeeperCore, as on testnet), runs the
 * keeper and the relay, serves the app pointed at the chain, and drives test/ui/flow.cjs in Chromium. The pool's
 * Hyperliquid account is a stand-in that fills every order at Hyperliquid testnet's live price (no keys needed); the
 * market data on the page is Hyperliquid testnet's own. Needs `npm run setup` and `npm run compile`
 * first, and Playwright's Chromium (preinstalled here; elsewhere `npx playwright install chromium`).
 * Screenshots land in build/ui/.
 */
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { createServer } from "vite";
import { deployAll } from "../src/deploy/deploy.ts";
import { Keeper, type TradingVenue } from "../src/keeper/keeper.ts";
import { Hyperliquid } from "../src/keeper/hyperliquid.ts";
import { startRelay } from "../src/keeper/relay.ts";
import { MARKETS } from "../src/deploy/markets.ts";

const ROOT = join(import.meta.dirname, "..");
const RPC = "http://127.0.0.1:8545";
// Hardhat's well-known test keys: no real funds anywhere.
const DEPLOYER = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const procs: ChildProcess[] = [];
const stop = () => procs.forEach((p) => p.kill());
process.on("exit", stop);

async function waitRpc() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("the local chain didn't start");
}

procs.push(spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["node", "--port", "8545"], { cwd: ROOT, stdio: "ignore" }));
await waitRpc();

const transport = http(RPC);
const pub = createPublicClient({ chain: hardhat, transport });
const wallet = createWalletClient({ chain: hardhat, transport, account: DEPLOYER });
const testnet = new Hyperliquid("testnet");
const quotes = await testnet.prices();
const dep = await deployAll(wallet, pub, Object.fromEntries(MARKETS.map((m) => [m.coin, BigInt(Math.round(quotes[m.coin]!.markPx * 1e6))])), {
  coreKind: "keeper", hyperliquid: "testnet", hlAccount: "0x000000000000000000000000000000000000dEaD", relay: "http://127.0.0.1:18788",
});
const venue: TradingVenue = {
  account: dep.hlAccount,
  prices: () => testnet.prices(),
  accountValue: async () => 1_000_000,
  place: async (o) => ({ size: o.coins, px: (await testnet.prices())[dep.markets.find((m) => m.asset === o.asset)!.coin]!.markPx }),
  fillOf: async () => null,
};
const relay = startRelay(wallet, pub, dep, 18788);
console.log(`deployed locally: pool ${dep.pool}`);

execSync("npm run -s app:assets", { cwd: ROOT, stdio: "inherit" });
const depFile = join(ROOT, "app", "public", "deployment.json");
writeFileSync(depFile, JSON.stringify(dep));

let running = true;
const keeper = new Keeper(wallet, pub, dep, venue);
(async () => {
  while (running) {
    await keeper.tick().catch((e) => console.error("keeper:", (e as Error).message.split("\n")[0]));
    await new Promise((r) => setTimeout(r, 2000));
  }
})();

process.env.VITE_RPC_URL = RPC;
process.env.VITE_CHAIN_ID = "31337";
const server = await createServer({ configFile: join(ROOT, "app", "vite.config.ts"), server: { port: 5181, strictPort: true } });
await server.listen();

const shots = join(ROOT, "build", "ui");
mkdirSync(shots, { recursive: true });
const globalModules = execSync("npm root -g").toString().trim();
const code = await new Promise<number>((resolve) => {
  const p = spawn(process.execPath, [join(ROOT, "test", "ui", "flow.cjs")], {
    stdio: "inherit",
    env: { ...process.env, NODE_PATH: globalModules, APP_URL: "http://localhost:5181/", SHOTS: shots },
  });
  p.on("exit", (c) => resolve(c ?? 1));
});

running = false;
await server.close();
relay.close();
rmSync(depFile, { force: true }); // the local deployment must not linger for the testnet app
stop();
console.log(code === 0 ? `passed; screenshots in ${shots}` : "FAILED");
process.exit(code);
