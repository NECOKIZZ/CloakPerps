# Rooq × Cloak: private perps with Hyperliquid's liquidity on Elysium

*From the Cloak team, December 2026. Everything here about Rooq comes from your public contracts, verified source, API,
SDK and docs, and Elysium testnet. Everything about Cloak and Gloam can be checked on Elysium mainnet.*

---

## The goal

**Hyperliquid's liquidity, with full privacy, on Elysium.** Traders on Elysium trade against Hyperliquid's real book,
and nobody can see who they are or what they hold. We think the fastest and best way there is for Rooq and Cloak to
build it together. This document explains why.

---

## 1. Your three questions

**Whose privacy layer?** Two layers, for two jobs.
- **Money: [@gloamtrade](https://gloam.trade)'s shielded vault.** Balances and spot are private notes there. The vault
  has been live on Elysium mainnet since 9 November 2026 (`0x89d3042390204f57b8b4F8949D3c2203E4002164`).
  - Its proofs are Groth16, with final keys from a 13-contributor trusted setup.
  - Kann Audits reviewed its vault contracts and found no critical, high or medium issues
    ([report, 1 Nov 2026](https://www.gloam.trade/audits/gloam-kann-security-review-2026-11-01.pdf)).
- **Perps: our own circuits.** Gloam's circuits prove one thing: "I own a note worth this much." A perps position isn't
  a balance. Its value depends on market, side, entry, stop and funding, and Gloam's verifier is fixed on chain. So
  for perps we built our own circuits on the same hash, tree and key derivation, so one signature still opens
  everything.
- **Our own layer on top:** a relay, so no wallet ever sends a transaction, and one-time "seat" accounts for apps that
  need an ordinary address.

**What a position looks like on chain.**
- **A perps position is a private note in our circuits,** not an account. Nothing ties it to a wallet or to the same
  trader's other positions. Margin comes out of a vault note and goes back into one.
- **Orders are netted.** Each market's waiting orders are summed into one net order. That order goes to Hyperliquid's
  book through one shared account, held by a custody contract on HyperEVM. Hyperliquid sees the pool's net trade, never
  an individual trader.
- **Our relay sends every call,** so the trader's wallet never appears.
- **Honest limit:** each order is still visible on Elysium as an anonymous one-off entry (market, side, size), because
  stops and fills have to be checked. Your encrypted records would close exactly that gap (see section 5).
- **For apps that need an ordinary address,** like Pantheon, Eloscape and Montra, a one-time seat funded from the vault
  acts for the user, and the wallet still never appears.

**Mainnet or testnet?** Mainnet, with real USDC and HYPE, integrated with three live Elysium apps: private Eloscape
plays, private Montra launches and holding, and Pantheon perps. Live numbers are at
[elysium.oncloak.xyz/activity](https://elysium.oncloak.xyz/activity).

---

## 2. Proof of work

| | |
|---|---|
| HYPE shielded through Gloam's vault on Elysium, all-time | **171.5 HYPE in** across 100 deposits; **166.4 HYPE out** across 97 withdrawals |
| USDC through the vault | 28.9 USDC in and 11.9 USDC out |
| Private transfers inside the vault | 49 |
| Share driven by Cloak | **62 of the 100 deposits** came through Cloak's contracts |
| Live integrations on Elysium mainnet | Eloscape, Montra and Pantheon |
| Community | [COMMUNITY: fill in or delete] |
| Ecosystem | [KINETIQ: fill in or delete] |

**How we counted.** We read every `Shielded` and `Unshielded` event the vault has emitted since its deploy block
(3,248,495), up to 4 December 2026. The totals reconcile exactly with the vault's current balance once uncollected exit
fees are added back. Anyone can recount them.

---

## 3. Our read of what Rooq built

We went through Rooq properly: the verified contracts (`PrivatePairs`, `ShieldedPool`, `PrivateSpot`, `PrivateMarkets`,
`OracleAdapter`), the bundle, the API at `elysium-api.rooq.trade`, `@rooq/private-sdk`, the docs, and the transactions on
Elysium testnet.

**Where Rooq is strong. It's the best position privacy we've seen on Elysium.**
- **Positions are encrypted notes.** Size, side, entry, margin and PnL never reach the public chain. Records are
  encrypted in-circuit to exactly the parties that need them.
- **A mature proving stack.** Noir with UltraHonk, proved in the browser, on a universal setup with no per-circuit
  ceremony. About 19 verifiers cover locks, pairs, funding, liquidation, exits and release.
- **An operator that can't trap funds.**
  - The pool is immutable, with no admin.
  - A matured exit request forces a close after 7 days.
  - A dead oracle settles at entry.
- **Careful engineering:** uniform fee notes so paid and free calls look the same, prices the contract supplies, numbered
  decision logs.

That's a better circuit stack than ours. In a joint product, we'd rather use yours than keep building our own.

**Where Rooq is held back.** Most of this is stated in your own docs.

1. **Liquidity.**
   - Each position's counterparty is one maker, and today that maker is Rooq's own bot.
   - Open interest is capped at $100k–$500k per market.
   - The house carries the risk, and no trader gets Hyperliquid's depth.
2. **Prices.**
   - One relay reads Hyperliquid's price from its API and posts it on chain.
   - When that relay stalls, everything stops. On Elysium testnet, every market has shown "price delayed, new positions
     paused" since 3 December.
3. **The edges of privacy.**
   - A shield shows the depositor's wallet and amount, and withdrawals show the recipient.
   - The coordinator sees every lock's terms, and both risk workers can read every open position.
   - On testnet these run on one server.
   - The chain is private, but the person isn't.
4. **No real-money track record yet.** Testnet only, with a mock token, and no external audit.

---

## 4. What Cloak brings

- **Hyperliquid execution.** Our private perps engine nets orders per market and trades them on Hyperliquid's real
  book through one shared account, with margin kept on Elysium. Hyperliquid's traders take the other side, not the house. It also has:
  - custody of the Hyperliquid account by a contract on HyperEVM;
  - mandatory stops, so no trader's loss reaches anyone else;
  - a backup fund.
- **Ready for Elysium's precompiles.** We've built adapters for Kinetiq's HyperCore read precompile and
  ElysiumCoreWriter, written to Kinetiq's spec. Once they ship:
  - prices and positions are read from HyperCore on chain, not from a relay;
  - orders go to Hyperliquid directly.
- **Person-level privacy, live today.** Money moves as notes from Gloam's audited vault, and our relay sends every call. No wallet touches
  the pool, so even the operator sees positions without knowing whose they are.
- **Users and flow already on Elysium mainnet**, plus Gloam's compliance tooling as documented at
  [gloam.trade/compliance](https://gloam.trade/compliance):
  - OFAC screening of deposits and cash-outs in Gloam's app and relay;
  - per-asset deposit caps;
  - balance proofs the holder chooses to share;
  - no admin withdraw, and a 3-day public timelock on rule changes.

---

## 5. Together

| Need | Rooq has it | Cloak has it |
|---|---|---|
| Hyperliquid liquidity | — | ✓ |
| Prices from HyperCore, not a relay | — | ✓ (ready for the precompiles) |
| Encrypted positions (size, side, PnL hidden) | ✓ | partial |
| No wallet linked, even from the operator | — | ✓ |
| Live on mainnet with real money | — | ✓ |
| Operator can't trap funds | ✓ | ✓ |

**The combined product:**
- Your circuits keep every position encrypted, and our engine nets positions into Hyperliquid in batches.
- The public sees only one account's net trades on Hyperliquid, and no single trader's size, side or identity.
- Liquidity is Hyperliquid's book, not one house maker.
- Margin comes from vault notes and every call goes through the relay, so nobody, operator included, knows whose position is whose.

**Stated honestly:** the shared account's net trades on Hyperliquid are public by nature, and timing analysis matters
when traffic is thin. What we promise is that nothing links a trade to a person, and individual positions stay hidden
inside the batch.

**A proposed split:**
- **Rooq** owns the position circuits and the private risk logic: open, update, close, liquidate, funding. Your pair
  circuits would be adapted to a shared Hyperliquid account as the counterparty, instead of a single maker.
- **Cloak** owns Hyperliquid execution, custody, the precompile integration, vault funding and the relay, and brings its
  Elysium users.
- **One product**, with both front ends routing into it.

Neither of us gets there alone. Rooq would have to build the whole Hyperliquid side, and Cloak would have to rebuild
circuits Rooq already has.

---

## 6. Next steps

1. **A call this week** to walk through both stacks.
2. **A joint testnet run:** a position funded from a vault note, encrypted with Rooq's circuits, filled on Hyperliquid testnet through
   our engine, and returned to the vault.
3. **When Kinetiq's precompiles ship,** move prices and execution onto them and plan a capped mainnet launch together.

If Hyperliquid liquidity and full privacy is where you want Rooq to go, we think this is the fastest way there for both
of us.
