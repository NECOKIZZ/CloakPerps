/**
 * The trading page in Chromium, as a person uses it: connect, go private, get test USDC, deposit, place a long, wait
 * for the keeper's batch, close, claim, withdraw. Run by scripts/ui-test.ts, which starts the chain, the deploy, the
 * keeper and the app. The "wallet" forwards to the local chain's unlocked test account (no real funds).
 */
const { chromium } = require("playwright");
const APP = process.env.APP_URL ?? "http://localhost:5181/";
const SHOTS = process.env.SHOTS ?? ".";
const ADDR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // Hardhat's test account #2: no real funds
(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1600, height: 1000 }, colorScheme: "dark" });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.addInitScript((addr) => {
    window.ethereum = { request: async ({ method, params }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [addr];
      if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
      const r = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json();
      if (j.error) throw j.error;
      return j.result;
    } };
  }, ADDR);
  const t0 = Date.now();
  const log = (s) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
  const status = async () => (await p.locator(".form .status").first().textContent().catch(() => "")) || "";
  const waitFor = async (what, f, ms = 120000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await f()) return log(what); await p.waitForTimeout(500); }
    await p.screenshot({ path: `${SHOTS}/flow-fail.png` });
    throw new Error(`timed out: ${what}; status: ${await status()}`);
  };
  await p.goto(APP, { waitUntil: "domcontentloaded" });
  await p.waitForTimeout(4000);
  await p.getByRole("button", { name: "Connect" }).first().click();
  await waitFor("wallet connected", () => p.getByRole("button", { name: "Go private" }).first().isVisible());
  await p.getByRole("button", { name: "Go private" }).first().click();
  await waitFor("private account open", () => p.getByText("No open positions yet.").isVisible());
  await p.locator(".balance").getByRole("button", { name: "Deposit" }).click();
  await p.getByRole("button", { name: "Get 10,000 test USDC" }).click();
  await waitFor("test USDC minted", async () => /Wallet: \$10,000/.test(await p.locator(".modal").textContent()));
  await p.locator(".modal").getByRole("button", { name: "Deposit", exact: true }).click();
  await waitFor("deposited $1,000 privately", async () => (await p.locator(".balance .stat").textContent()) === "$1,000.00");
  await p.screenshot({ path: `${SHOTS}/flow-1-deposited.png` });
  await p.getByRole("button", { name: "Place long privately" }).click();
  await waitFor("order proved and sent", () => p.getByText("Opening in the next batch").isVisible().catch(() => false), 180000);
  await waitFor("filled by the keeper's batch", async () => (await p.locator(".tbl tbody tr").first().textContent()).includes("Open") && !(await p.locator(".tbl tbody tr").first().textContent()).includes("next batch"));
  await p.screenshot({ path: `${SHOTS}/flow-2-open.png` });
  await p.getByRole("button", { name: "Pool" }).click();
  await waitFor("the Pool tab shows the float", async () => /Float used/.test(await p.locator(".bottom").textContent()) && /\$1,000,000\.00/.test(await p.locator(".bottom").textContent()));
  await p.screenshot({ path: `${SHOTS}/flow-2b-pool.png` });
  await p.getByRole("button", { name: /^Positions/ }).click();
  await p.locator(".tbl").getByRole("button", { name: "Close" }).click();
  await waitFor("closed by the keeper's batch", () => p.locator(".tbl").getByRole("button", { name: "Claim" }).isVisible(), 180000);
  await p.screenshot({ path: `${SHOTS}/flow-3-closed.png` });
  await p.locator(".tbl").getByRole("button", { name: "Claim" }).click();
  await waitFor("claimed back into the private balance", () => p.getByText("No open positions yet.").isVisible(), 180000);
  log(`private balance now ${await p.locator(".balance .stat").textContent()}`);
  await p.locator(".balance").getByRole("button", { name: "Withdraw" }).click();
  await p.locator(".modal").getByRole("button", { name: "Withdraw", exact: true }).click();
  await waitFor("withdrawn to the wallet", async () => (await p.locator(".balance .stat").textContent()) === "$0.00", 180000);
  await p.screenshot({ path: `${SHOTS}/flow-4-withdrawn.png` });
  if (errors.length) throw new Error("page errors:\n" + errors.slice(0, 5).join("\n"));
  console.log("no page errors");
  // The wallet sent only public steps (mint, approve, deposit); every private action came from the relayer.
  const sent = await fetch("http://127.0.0.1:8545", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionCount", params: [ADDR, "latest"] }) }).then((r) => r.json());
  if (Number(sent.result) !== 3) throw new Error(`the trader's wallet sent ${Number(sent.result)} transactions, expected 3 (mint, approve, deposit)`);
  console.log("the trader's wallet sent only mint, approve and deposit: every private action went through the relay");
  await b.close();
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
