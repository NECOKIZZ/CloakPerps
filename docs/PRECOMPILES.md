# Ready for Elysium's precompiles

Kinetiq's HyperCore read precompile and ElysiumCoreWriter are not published yet. Checked Dec 3, 2026: there's no
address, ABI, action ids or callback signature. Kinetiq's docs say they ship in an ArbOS upgrade "about four weeks
after mainnet". Mainnet launched Nov 9, so that's around Dec 7.

**Dec 10:** Kinetiq announced the precompiles go to testnet "in the coming days", with documentation, and that the
same upgrade cuts native bridging from 24 hours to 1 hour, with instant bridges as an option. **Dec 11, on chain:**
testnet and mainnet both still report ArbOS 61 (`ArbSys.arbOSVersion()` returns 116, i.e. 55 + 61), and there's no
code at `0x…0800`–`0x…0811`. The day testnet's ArbOS version changes is the day to start the checklist below. This page says what is built against them already,
what was assumed, and what to change on the day they ship.

## What's built

The pool only ever talks to `IHyperCore` (`contracts/core/IHyperCore.sol`). Three things implement it:

| Adapter | Where | Prices, positions, account value | Orders and fills |
|---|---|---|---|
| `MockHyperCore` | tests, paper mode | set by tests or the keeper | fills at once |
| `KeeperCore` | Hyperliquid testnet, now | the keeper's feed | the keeper places intents with the agent key and reports fills |
| **`ElysiumCore`** | **Elysium, once the precompiles ship** | **the read precompile, refused when stale** | **ElysiumCoreWriter intents; fills by callback, once per nonce** |

`ElysiumCore` (`contracts/core/ElysiumCore.sol`) is written to how Kinetiq describes the precompiles:

- **Reads** carry HyperCore's time, and the adapter refuses any older than `maxAge` (60 s). Kinetiq: "contracts
  should enforce their own freshness bounds".
- **Orders** go out as intents for the pool's bound HyperCore account, which is PoolCustody's on HyperEVM. A
  registrar signs them as the account's trade-only agent. The adapter keeps nonce → order.
- **Results** come back by callback, paid from a HYPE escrow the adapter prefunds (`fundCallbacks`). A result
  delivered twice is handled once. Kinetiq: "deduplicate by intent nonce".
- **Units:** pool lots ↔ Hyperliquid size ×1e8 through each asset's `K`; usd6 ↔ price ×1e8. K is fixed once an asset
  is listed.

`npm test` runs the pool end to end through `ElysiumCore` on `MockElysium`, a stand-in behaving as the docs describe
(`test/elysium.test.ts`):

- an intent goes out, and the fill comes back once even when it's delivered twice;
- a partial fill reconciles;
- a stale read is refused;
- a tampered account makes the market close-only.

`deployAll(…, { coreKind: "elysium", elysium: { reader, writer } })` deploys it against the real addresses.

## Reconciliation: what makes fills trustless

`reconcile(market)`, open to anyone, checks the pool's real Hyperliquid position against its books. The books are the
book's positions plus the house's, give or take the lots of orders still unanswered (`unanswered`) and one lot of
rounding. A difference means a fill was misreported, or someone traded the account with the agent key. The market
goes close-only, so nobody opens against wrong books.

- **Today (KeeperCore):** the keeper posts the account's positions (`feedPositions`) and runs the check after every
  feed. It catches mistakes, but it's still the keeper's word.
- **With the precompile (ElysiumCore):** the pool reads the position from HyperCore itself, so anyone's check is
  real.

## On the day they ship

1. Replace the three reader functions and two writer functions in `contracts/core/IElysium.sol` with Kinetiq's real
   signatures. Fix the few calls in `ElysiumCore` to match: unit scaling, the action encoding, and the callback's
   decoding.
2. Point `MockElysium` at the same shapes, and run `npm test`.
3. Bind PoolCustody's HyperCore account on the predeploy, and approve the registrar as its agent. Approving goes
   through PoolCustody's delayed `addAgent`, as a HyperEVM CoreWriter action.
4. Deploy with `coreKind: "elysium"` on Elysium testnet first. Run the custody trial and a small round trip.

## Assumed, to confirm with Kinetiq

1. **Funding.** The docs list prices, balances and positions as reads, but not funding. ElysiumCore takes cumulative
   funding from a feeder until a funding read exists. Is there one: a rate, or a cumulative index per asset?
2. **Account value.** Is there a margin-summary read (account value, margin used), or do we sum balances and
   positions ourselves?
3. **Binding an account a contract doesn't own.** Can our Elysium contract bind PoolCustody's HyperCore account
   (owned by a HyperEVM contract) and name a registrar? Is the agent approval the same step as naming the registrar?
4. **Action encoding.** Same as HyperEVM CoreWriter (version byte, 3-byte action id, abi-encoded limit order with tif
   and cloid)?
5. **Callback.** Its signature, what an order's result carries (filled size, average price, or the raw HyperCore
   response), and whether an immediate-or-cancel order that doesn't fill still gets a result. The pool needs a result
   for every order, so an unanswered batch has to be expired.
6. **Cancelling.** Can an intent not yet placed be withdrawn? The adapter assumes not. A batch expiry books any late
   fill to the house.
7. **Testnet.** Do the predeploys ship on Elysium testnet (99801) the same day?
