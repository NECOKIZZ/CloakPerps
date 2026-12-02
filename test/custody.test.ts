/**
 * PoolCustody, the HyperEVM contract that owns the pool's Hyperliquid account (SPEC.md section 9), on Hardhat's chain
 * with stand-ins copied to HyperEVM's system addresses: CoreWriter records each action, and the withdrawable and
 * margin summary precompiles answer what the test sets.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import hre from "hardhat";
import { decodeAbiParameters, keccak256, toFunctionSelector, toHex, type Address, type Hex } from "viem";

const CORE_WRITER = "0x3333333333333333333333333333333333333333" as Address;
const WITHDRAWABLE = "0x0000000000000000000000000000000000000803" as Address;
const MARGIN = "0x000000000000000000000000000000000000080F" as Address;
const USDC_SYSTEM = "0x2000000000000000000000000000000000000000" as Address;
const DAY = 86_400n;
const usd = (x: number) => BigInt(Math.round(x * 1e6));

async function setup(opts: { coreDeposit?: boolean } = {}) {
  const conn = await hre.network.connect();
  const { viem } = conn;
  const [admin, operator, agent, stranger, pool] = await viem.getWalletClients();
  const pub = await viem.getPublicClient();
  const rpc = (method: string, params: unknown[]) => conn.provider.request({ method, params });

  // Stand-ins at the system addresses: deploy each, then copy its code there.
  const etch = async (name: string, at: Address) => {
    const c = (await viem.deployContract(name as never)) as { address: Address };
    await rpc("hardhat_setCode", [at, await pub.getCode({ address: c.address })]);
    return viem.getContractAt(name as never, at);
  };
  const writer = (await etch("MockCoreWriter", CORE_WRITER)) as any;
  const withdrawable = (await etch("MockWithdrawable", WITHDRAWABLE)) as any;
  const margin = (await etch("MockMarginSummary", MARGIN)) as any;

  const usdc = (await viem.deployContract("TestUSDC")) as any;
  const router = (await viem.deployContract("MockGatewayRouter", [usdc.address])) as any;
  const cdw = (await viem.deployContract("MockCoreDepositWallet", [usdc.address])) as any;
  const config = {
    usdc: usdc.address,
    usdcToken: 0n,
    usdcSystem: USDC_SYSTEM,
    coreDeposit: opts.coreDeposit ? cdw.address : "0x0000000000000000000000000000000000000000",
    weiPerUsd6: 100n,
    router: router.address,
    pool: pool!.account.address,
    agentDelay: 2n * DAY,
    keepBps: 1500,
    admin: admin!.account.address,
    operator: operator!.account.address,
    firstAgent: agent!.account.address,
    firstAgentName: "keeper",
  };
  const custody = (await viem.deployContract("PoolCustody", [config])) as any;
  // Sends from a chosen wallet. With automine on, the call is simulated first so a revert reports its error's name;
  // with it off (several transactions in one block), it's sent as is, at a fixed gas, and mined as it lands.
  const as = (w: typeof admin) => ({
    write: new Proxy({}, {
      get: (_, functionName: string) => async (args: unknown[] = [], opts: { value?: bigint } = {}) => {
        const call = { address: custody.address, abi: custody.abi, functionName, args, account: w!.account, ...(opts.value ? { value: opts.value } : {}) };
        if (mining) await pub.simulateContract(call as never);
        const hash = await w!.writeContract({ ...call, gas: 3_000_000n } as never);
        if (mining) await pub.waitForTransactionReceipt({ hash });
        return hash;
      },
    }) as any,
  });
  let mining = true;

  /** Every CoreWriter action this test has sent, decoded by its action id. */
  const actions = async () => {
    const n = Number(await writer.read.count());
    const out: { user: Address; id: number; body: Hex }[] = [];
    for (let i = 0; i < n; i++) {
      const [user, data] = (await writer.read.actionAt([BigInt(i)])) as [Address, Hex];
      assert.equal(data.slice(0, 4), "0x01", "encoding version 1");
      out.push({ user, id: parseInt(data.slice(4, 10), 16), body: ("0x" + data.slice(10)) as Hex });
    }
    return out;
  };
  const time = async (s: bigint) => {
    await rpc("evm_increaseTime", [Number(s)]);
    await rpc("evm_mine", []);
  };
  const noAutomine = async (on: boolean) => { mining = !on; await rpc("evm_setAutomine", [!on]); };
  return { pub, rpc, admin: admin!, operator: operator!, agent: agent!, stranger: stranger!, pool: pool!, writer, withdrawable, margin, usdc, router, cdw, custody, as, actions, time, noAutomine, config };
}

/** The call reverts with the custom error `error` (by name, or by its selector in the node's revert data). */
const rejects = (p: Promise<unknown>, error: string) =>
  assert.rejects(p, (e: Error) => {
    const selector = toFunctionSelector(`${error}()`).slice(2);
    let text = "";
    for (let x: any = e; x; x = x.cause) text += `${x.message ?? ""} ${x.details ?? ""} ${JSON.stringify(x.data ?? "")} `;
    return text.includes(error) || text.includes(selector);
  }, `expected ${error}`);

test("the first agent is approvable at once, by anyone, as the account's own action", async () => {
  const s = await setup();
  await s.as(s.stranger).write.approveAgent(["keeper"]);
  const [a] = await s.actions();
  assert.equal(a!.user.toLowerCase(), s.custody.address.toLowerCase(), "runs as the custody contract's account");
  assert.equal(a!.id, 9, "add API wallet");
  const [agent, name] = decodeAbiParameters([{ type: "address" }, { type: "string" }], a!.body);
  assert.equal(agent.toLowerCase(), s.agent.account.address.toLowerCase());
  assert.equal(name, "keeper");
  assert.equal((await s.custody.read.agents(["keeper"])).toLowerCase(), s.agent.account.address.toLowerCase());
  // Re-sendable (HyperCore drops it silently until the account exists).
  await s.as(s.stranger).write.approveAgent(["keeper"]);
  assert.equal((await s.actions()).length, 2);
});

test("a new agent waits out the delay; a revoke is immediate", async () => {
  const s = await setup();
  const next = s.stranger.account.address;
  await rejects(s.as(s.stranger).write.proposeAgent(["spare", next]), "Unauthorized");
  await s.as(s.admin).write.proposeAgent(["spare", next]);
  await rejects(s.as(s.stranger).write.approveAgent(["spare"]), "NotReady");
  await s.time(2n * DAY - 10n);
  await rejects(s.as(s.stranger).write.approveAgent(["spare"]), "NotReady");
  await s.time(10n);
  await s.as(s.stranger).write.approveAgent(["spare"]);
  assert.equal((await s.custody.read.agents(["spare"])).toLowerCase(), next.toLowerCase());

  // Revoke: the name goes to an address nobody holds a key for, at once, and its proposal is dropped.
  await s.as(s.admin).write.proposeAgent(["spare", s.operator.account.address]);
  await s.as(s.admin).write.revokeAgent(["spare"]);
  const revoked = (await s.custody.read.REVOKED()) as Address;
  assert.equal(revoked.toLowerCase(), ("0x" + keccak256(toHex("cloakperps.custody.revoked")).slice(-40)).toLowerCase());
  const last = (await s.actions()).at(-1)!;
  assert.equal(last.id, 9);
  const [who, name] = decodeAbiParameters([{ type: "address" }, { type: "string" }], last.body);
  assert.equal(who.toLowerCase(), revoked.toLowerCase());
  assert.equal(name, "spare");
  await s.time(3n * DAY);
  await rejects(s.as(s.stranger).write.approveAgent(["spare"]), "Nothing");
  await rejects(s.as(s.admin).write.proposeAgent(["spare", revoked]), "BadParams");
});

test("deposits: the linked-token route (system address, then spot to perp)", async () => {
  const s = await setup();
  await rejects(s.as(s.stranger).write.deposit(), "Nothing");
  await s.usdc.write.mint([s.custody.address, usd(5_000)]);
  await s.as(s.stranger).write.deposit();
  assert.equal(await s.usdc.read.balanceOf([USDC_SYSTEM]), usd(5_000));
  const [a] = await s.actions();
  assert.equal(a!.id, 7, "USD class transfer");
  assert.deepEqual(decodeAbiParameters([{ type: "uint64" }, { type: "bool" }], a!.body), [usd(5_000), true]);
});

test("deposits: Circle's CoreDepositWallet route, straight to the perp dex", async () => {
  const s = await setup({ coreDeposit: true });
  await s.usdc.write.mint([s.custody.address, usd(5_000)]);
  await s.as(s.stranger).write.deposit();
  assert.equal(await s.usdc.read.balanceOf([s.cdw.address]), usd(5_000));
  assert.equal((await s.cdw.read.lastFrom()).toLowerCase(), s.custody.address.toLowerCase());
  assert.equal(await s.cdw.read.lastDex(), 0);
  assert.equal((await s.actions()).length, 0, "no CoreWriter action needed");
});

test("release keeps the floor, counts every release in a block together, and only the operator may while positions are open", async () => {
  const s = await setup();
  // $100k withdrawable, $200k of open notional: the floor keeps 15% of 200k = 30k.
  await s.withdrawable.write.set([usd(100_000)]);
  await s.margin.write.set([usd(150_000), usd(20_000), usd(200_000), usd(150_000)]);
  assert.equal(await s.custody.read.releasable(), usd(70_000));
  await rejects(s.as(s.stranger).write.release([usd(1_000)]), "Unauthorized");
  await rejects(s.as(s.operator).write.release([usd(70_001)]), "AboveFloor");

  // Two releases in one block can't both use the same reading.
  await s.noAutomine(true);
  const h1 = await s.as(s.operator).write.release([usd(40_000)]);
  const h2 = await s.as(s.operator).write.release([usd(40_000)]);
  await s.rpc("evm_mine", []);
  await s.noAutomine(false);
  const r1 = await s.pub.getTransactionReceipt({ hash: h1 });
  const r2 = await s.pub.getTransactionReceipt({ hash: h2 });
  assert.equal(r1.status, "success");
  assert.equal(r2.status, "reverted", "the second would cross the floor on the same reading");
  assert.equal(await s.custody.read.owedToPool(), usd(40_000));

  // The release: perp to spot, then spot USDC to its system address (8-decimal wei).
  const [cls, send] = await s.actions();
  assert.equal(cls!.id, 7);
  assert.deepEqual(decodeAbiParameters([{ type: "uint64" }, { type: "bool" }], cls!.body), [usd(40_000), false]);
  assert.equal(send!.id, 6, "spot send");
  const [dest, token, wei] = decodeAbiParameters([{ type: "address" }, { type: "uint64" }, { type: "uint64" }], send!.body);
  assert.equal(dest.toLowerCase(), USDC_SYSTEM.toLowerCase());
  assert.equal(token, 0n);
  assert.equal(wei, usd(40_000) * 100n);

  // A flat account: anyone may release (the float coming home in full).
  await s.margin.write.set([usd(100_000), 0n, 0n, usd(100_000)]);
  await s.as(s.stranger).write.release([usd(60_000)]);
  assert.equal(await s.custody.read.owedToPool(), usd(100_000));
});

test("money out goes only to the pool, and money owed to the pool is never deposited back", async () => {
  const s = await setup();
  await s.withdrawable.write.set([usd(50_000)]);
  await s.margin.write.set([usd(50_000), 0n, 0n, usd(50_000)]);
  await s.as(s.operator).write.release([usd(30_000)]);
  await rejects(s.as(s.operator).write.bridgeOut([300_000n, 1n, 1_000n], { value: 301_000n }), "Nothing"); // hasn't arrived on HyperEVM yet

  // HyperCore credits the released USDC, and a fresh deposit lands next to it.
  await s.usdc.write.mint([s.custody.address, usd(30_000) + usd(2_000)]);
  assert.equal(await s.custody.read.depositable(), usd(2_000));
  await s.as(s.stranger).write.deposit();
  assert.equal(await s.usdc.read.balanceOf([USDC_SYSTEM]), usd(2_000), "only the deposit went in");

  // Fees too low to run on Elysium by themselves are refused; so is anyone but the operator in the first day.
  await rejects(s.as(s.operator).write.bridgeOut([299_999n, 1n, 1_000n], { value: 300_999n }), "BadParams");
  await rejects(s.as(s.operator).write.bridgeOut([300_000n, 1n, 999n], { value: 301_000n }), "BadParams");
  await rejects(s.as(s.operator).write.bridgeOut([300_000n, 1n, 1_000n], { value: 300_999n }), "BadParams");
  await rejects(s.as(s.stranger).write.bridgeOut([300_000n, 1n, 1_000n], { value: 301_000n }), "Unauthorized");
  await s.time(DAY);
  await s.as(s.stranger).write.bridgeOut([300_000n, 1n, 1_000n], { value: 301_000n });
  assert.equal((await s.router.read.lastTo()).toLowerCase(), s.pool.account.address.toLowerCase());
  assert.equal((await s.router.read.lastRefundTo()).toLowerCase(), s.pool.account.address.toLowerCase());
  assert.equal(await s.router.read.lastAmount(), usd(30_000));
  assert.equal(await s.router.read.lastValue(), 301_000n);
  assert.equal(await s.custody.read.owedToPool(), 0n);
  assert.equal(await s.usdc.read.balanceOf([s.custody.address]), 0n);
});

test("admin hand-over is two steps, and the operator can be changed", async () => {
  const s = await setup();
  await rejects(s.as(s.stranger).write.setOperator([s.stranger.account.address]), "Unauthorized");
  await s.as(s.admin).write.setOperator([s.stranger.account.address]);
  assert.equal((await s.custody.read.operator()).toLowerCase(), s.stranger.account.address.toLowerCase());
  await s.as(s.admin).write.proposeAdmin([s.operator.account.address]);
  await rejects(s.as(s.stranger).write.acceptAdmin(), "Unauthorized");
  await s.as(s.operator).write.acceptAdmin();
  assert.equal((await s.custody.read.admin()).toLowerCase(), s.operator.account.address.toLowerCase());
});

test("deploy refuses a delay under a day, a floor under 5%, and missing addresses", async () => {
  const s = await setup();
  const { viem } = await hre.network.connect();
  for (const bad of [{ agentDelay: DAY - 1n }, { keepBps: 499 }, { pool: "0x0000000000000000000000000000000000000000" }]) {
    await rejects(viem.deployContract("PoolCustody", [{ ...s.config, ...bad }] as never), "BadParams");
  }
});
