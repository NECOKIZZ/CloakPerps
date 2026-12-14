# Private perps on Hyperliquid's liquidity, built on Elysium

**What it is, in one line:** trade on Hyperliquid's real order book from Elysium, and nobody (the public, Hyperliquid, or
us) can tell who you are or what you hold.

This document explains how the joint Rooq × Cloak product would work, piece by piece, in plain words with examples. It
combines:
- **Cloaked Perps**, our engine: `cloakperps`, `docs/SPEC.md`, as of Dec 11;
- **Rooq's circuits**, from its verified contracts and docs;
- **Gloam's post-quantum vault**, live on Elysium since Dec 9.

Where something is planned rather than built, it says so.

Status: a proposal for Friday's call. Nothing joint is built yet, and Rooq hasn't reviewed our repo.

---

## 1. The cast

| Piece | Plain-words job | Whose |
|---|---|---|
| **Gloam's vault** | The private wallet. Money sits there as private notes, and nobody can see whose. Its proofs are post-quantum since Dec 9. | Gloam (public infrastructure) |
| **Position circuits** | "Sealed envelopes with a notary stamp." Each position is a sealed envelope, and a proof is the stamp that says the maths inside is right without opening it. | **Rooq** |
| **The engine** | The trading floor. It collects orders, nets them, trades the total on Hyperliquid, and books everyone's share. | **Cloak** |
| **The shared Hyperliquid account** | One account on Hyperliquid that holds everyone's combined position. | **Cloak** |
| **Custody contract** (on HyperEVM) | Owns that account. Money can only ever leave it back to our pool on Elysium: no key can withdraw it anywhere else. | **Cloak** (built) |
| **Agent key** | The key that places orders on the shared account. It can trade, never withdraw. | Kinetiq's signer, our keeper, a spare |
| **Keepers** | Robots that watch prices, fire stops, and send batches. | **Cloak**, plus Rooq's risk workers (section 6) |
| **The float** | USDC already sitting in the Hyperliquid account, so trades never wait for a bridge. | **Cloak** |
| **The house** | Takes over a fired stop for the seconds it takes to sell it on Hyperliquid. Never bets against anyone. | **Cloak** |
| **Backup fund** | Pays only what is past a trader's whole deposit. Fed by trading fees. | **Cloak** |
| **Elysium precompiles** | Elysium's built-in plugs into Hyperliquid. The *read precompile* reads Hyperliquid's prices and accounts; *ElysiumCoreWriter* sends orders to Hyperliquid. | Kinetiq (testnet "in the coming days", Dec 10) |

---

## 2. The life of a trade (example)

BTC is at **$100,000**. Three traders, each with USDC in their private Gloam balance:

- Alice opens **long 1 BTC**, with $10,000 deposit (10x).
- Bob opens **short 0.4 BTC**, with $8,000 deposit (5x).
- Carol opens **long 0.2 BTC**, with $4,000 deposit (5x).

**Step 1: Deposit, privately.** Each takes USDC out of their private Gloam note into a perps position note. No wallet
appears anywhere: the proof does the work and the relay sends the transaction.

**Step 2: Seal the order.** Each trader's device builds the order with Rooq's circuits: market, side, size, deposit and
stop, all inside a sealed envelope. The stamp proves the rules are met:
- the deposit really exists;
- leverage is at most 10x;
- the stop is where it must be (section 4).

The public sees an envelope and a valid stamp, and nothing inside.

**Step 3: Net the batch.** The engine sums the waiting orders per market: +1 − 0.4 + 0.2 = **long 0.8 BTC**. Bob's short
is matched against Alice's long *inside* the pool. Only what's left over has to touch Hyperliquid.

**Step 4: Trade on Hyperliquid.** The engine emits one order intent. The agent places it through ElysiumCoreWriter in
about 100 ms: **buy 0.8 BTC** on the shared account. Hyperliquid's own traders take the other side, so we never bet
against our traders. The money is already there (the float), so nobody waits for a bridge.

**What Hyperliquid sees:** one account bought 0.8 BTC. Not Alice, not Bob, not that a short even existed.

**Step 5: The price moves.** BTC goes to **$102,000**.

| | Position | Profit |
|---|---|---|
| Alice | long 1 | **+$2,000** |
| Bob | short 0.4 | **−$800** |
| Carol | long 0.2 | **+$400** |
| Sum | long 0.8 | **+$1,600** |
| The shared account on Hyperliquid | long 0.8 | **+$1,600** ✓ |

The books always balance: the shared account is exactly the sum of everyone's private positions.

**Step 6: Close and get paid.** Alice closes. Her close joins the next batch and sells 1 BTC net on Hyperliquid. Her
proof shows deposit + profit − fees = $12,000 minus fees, and a new private USDC note appears for her. Losers' deposits
never left Elysium, so they pay winners first. If more is needed, the custody contract sends USDC back from Hyperliquid
in about a minute.

---

## 3. Who sees what

| Who | Sees | Never sees |
|---|---|---|
| **Anyone on Elysium** | Envelopes and valid stamps; each batch's net order; stop *bands* (section 5); deposits into and cash-outs from Gloam's vault | Who traded, deposits, exact stops, which positions belong together |
| **Hyperliquid** | One shared account's net trades | Any individual trader |
| **The engine and keepers** | Order sizes and exact stops (to net and fire them) | **Names**: the money came from the vault, through the relay |
| **Rooq's risk workers** | The positions they monitor | **Names** |

**How the joint version beats each product alone:**
- In Cloaked Perps today, each order's size and side are public on Elysium as an anonymous entry, because the contract
  must add up the batch.
- Rooq already has a circuit that adds up **sealed** open-interest changes and publishes only the total (its
  funding-epoch "fold").
- Used for batches, only the **net order** would be public, and Hyperliquid shows that anyway.

*Proposal; it needs joint design.*

---

## 4. Stops and jumps (our innovation)

**Every position has a mandatory stop.** It exists for one reason: so that one trader's loss can never reach anyone
else's money, because everyone shares one account.

**Where the stop can sit:**
- at the stop, the trader loses **at most 80% of the deposit**;
- the deposit must still hold a cushion **G** past the stop, for jumps: BTC 2%, ETH 3%, SOL 3%, HYPE 6%. G comes from
  the worst 5-second moves since 2023.
- leverage is capped at 10x at launch: BTC and ETH 10x, SOL 8x, HYPE 5x.

**When the price hits the stop,** it fires at once. It doesn't wait for a batch. The **house** takes the position over at
that price and sells it on Hyperliquid in its own lane, straight away.

**The rule: a jump past the stop is the trader's; a loss past the whole deposit is the fund's.**

- *Normal day.* A BTC long at $60,000 with a $6,000 deposit (10x) and a stop at $57,000. The price touches $57,000, the
  stop fires, and the trader loses $3,000 and gets $3,000 back.
- *A jump.* BTC jumps from $57,200 straight to $55,500. The stop fires at $55,500: a $4,500 loss, paid from the deposit,
  and $1,500 comes back. The fund pays nothing. That's the same as Binance, Bybit or Hyperliquid itself.
- *A crash past the deposit.* BTC jumps straight to $53,000: a $7,000 loss. The trader loses the $6,000 deposit and
  never more. The **backup fund** pays the other $1,000. **No other trader is touched.**

**Two more protections:**
- **Caps read from the stop book.** Before accepting an open, the contract checks that the fund could survive the worst
  recorded jump through every crowded stop level. If not, the open is refused, so caps grow only as the fund grows.
- **No socialised losses, ever.** If the fund ever goes below zero, every market stops opening until it's refilled,
  and nothing is taken from anyone's notes. Some private-perps designs charge every open position for a crash; we
  never do.

**Funding moves the stop, so positions never expire.** Paying funding slowly eats a deposit, and nobody can watch a
hidden deposit shrink. So the stop creeps closer as funding is paid, just like a liquidation price creeps on any
exchange. A trader whose stop is too close tops up: old note plus more USDC in, new note with a safer stop out, in
one proof.

**Take-profits** are optional. Either they go on a public take-profit book (they fire even while you're offline), or
they stay private on your device (they fire only while it's online).

---

## 5. Hidden stops (our innovation, planned)

A public stop gives things away: a rough idea of your deposit, and a habit that can link your positions. So:

- **The locked box.** Your device encrypts `(stop, take-profit, salt)` to each keeper and posts it with the order. The
  order carries only a fingerprint (a hash) of the stop. The open proof checks the safety rules against the hidden stop.
- **Firing is a reveal, not a proof.** When the price crosses your stop, a keeper reveals it. The contract checks the
  fingerprint matches and the price really is past it: one hash, as fast as today. A keeper can't fire you at a level
  you didn't set.
- **The band.** The public sees only a 1–2% band your stop is somewhere in. Example: stop $91,000, band
  $90,000–$92,000. That isn't enough to hunt.
- **The edge backstop.**
  - While the price is inside the band, only keepers can fire.
  - Once it's past the band's far edge, your stop has certainly been crossed, so anyone may fire it at the market price
    and earn a small reward.
  - So even if every keeper we run goes down, stops still fire, just a little late:

| | Your stop fires at |
|---|---|
| Keepers working | exactly $91,000 |
| All keepers down | about $90,000 (the band edge), by any bot |
| No edge rule | whenever a keeper comes back: $88k, $85k… |

**Rooq already has this mechanism.** Rooq's position records are already encrypted inside the proof to its risk workers,
so they can read exactly what they need to liquidate. That's the same "locked box, opened by keepers" that hidden stops
need, already built in Noir. **In the joint product, Rooq's risk workers become the keepers that fire hidden stops.** The
fingerprint, band and edge backstop are ours.

---

## 6. Liquidation: one system, not two

- **Cloaked Perps:** the stop *is* the liquidation. It sits before Hyperliquid's own liquidation price (82–91% of the
  way at 2x–10x), moves with funding, and the deposit's cushion G pays for jumps.
- **Rooq:** risk workers decrypt positions and prove "this one is under maintenance", and the contract fixes the price.

**Merged design:**
1. The mandatory, hidden stop does the work, fired by the keepers (Rooq's risk workers).
2. The band-edge backstop covers keeper failure.
3. Rooq's proof-checked liquidation stays as a last resort for anything the stop logic missed.
4. Rooq's **forced exit** stays too: a trader who thinks the operator is stalling can force a close after 7 days, so funds
   can never be trapped.
5. The house sells fired positions on Hyperliquid in its own lane, and the backup fund covers only what's past a deposit.

---

## 7. The money plumbing: trades never wait for a bridge

**The float.** The shared Hyperliquid account always holds spare USDC. In our simulations on real price history, it
needs about **9–12% of open interest** on normal days, and up to 14% in the worst months on record. Example: $1M of open
positions needs about $120k on Hyperliquid. Traders' margin stays on Elysium; the float backs it on Hyperliquid.

**The funding ladder.** The keeper watches the spare float every block and climbs one rung at a time:

| Spare float | What happens | Arrives in | Cost |
|---|---|---|---|
| Healthy | Nothing. Every trade fills at once. | — | — |
| Getting low | Bulk refill through Elysium's native bridge | ~1 hour after Kinetiq's upgrade (24 h today) | gas |
| Low | Also an emergency top-up through **Relay** (measured: 0.15%, about 1 second, up to about $250k–$900k each) | ~1 minute | 0.15%, paid by the pool, not the trader |
| Empty | Only trades that *add* to the net wait. Closes, and trades on the other side, still fill at once. | — | — |

**Money out** only ever goes Hyperliquid → custody contract → our Elysium pool, by code. Relay is never used for money
out, because then someone would have to trust an off-chain recipient.

**When something breaks:**

| Failure | What happens |
|---|---|
| Keeper down | A second agent (Kinetiq's signer) on the same account takes over |
| Hyperliquid doesn't answer a batch | After 2 minutes anyone can settle it as unfilled: opens refunded, closes reopened |
| Partial fill | Whole orders filled in turn; the sliver goes to the house and is sold back |
| Stale price | No opens, no fills at a stale price; stops wait for a fresh mark |
| A fill that doesn't match the account | The market goes close-only |

---

## 8. What the Elysium precompiles add

- **Read precompile.** Hyperliquid's mark price, funding and the shared account's position and balance, read straight
  from an Elysium contract, about 150–350 ms fresh. That means:
  - no price relay (Rooq's single relay, stalled since Dec 3, goes away);
  - every fill is checked against the account's real position.
- **ElysiumCoreWriter.** Our contract emits an order, and the agent places it on Hyperliquid in about 100 ms.
- **The 1-hour bridge,** plus "instant bridges" (Kinetiq, Dec 10), shrink the refill wait.

Our adapter (`ElysiumCore.sol`) is written to Kinetiq's description and swaps in behind the same interface as the
testnet keeper, with no change to the pool. On Dec 11 nothing was live yet (both chains were still on ArbOS 61).

---

## 9. Post-quantum

Two things a future quantum computer could break, and who covers each:

| Threat | Plain words | Covered by | Status |
|---|---|---|---|
| **Fake stamps** (forged proofs could drain funds) | Proofs must be hash-based | **Gloam's vault: live since Dec 9** (Spartan sumchecks, Keccak Merkle commitments, no trusted setup). Rooq: WHIR planned. Our perps circuits: still Groth16, to be replaced by the joint circuits. | Money: live. Positions: planned. |
| **Opened envelopes** (data saved today, decrypted in 10 years) | Encryption must be hybrid post-quantum | **Rooq's X-Wing** (ML-KEM-768 + X25519) | In design |
| **Account keys rebuilt from a wallet signature** | Root accounts in a passkey or a seed | Rooq's passkey plan; Turnkey for us | Partly |

**Honest limit:** Hyperliquid uses ordinary keys, so post-quantum protection stops at the shared account. That account
only ever shows net trades, so there's nothing personal there to harvest.

---

## 10. Who builds what

| Rooq | Cloak |
|---|---|
| Position circuits: open, close, update, fold, forced exit, liquidation proof | Engine: batching, netting, stop book, house, backup fund |
| Encrypted records to keepers; X-Wing; WHIR proofs | Hidden-stop fingerprint, band and edge backstop |
| Risk workers that become stop keepers | Custody contract on HyperEVM; agent setup; precompile adapter |
| | Float and funding ladder (native bridge, Relay) |
| | Funding from Gloam's vault; relay; our Elysium users |

**Dropped:**
- Cloak's own Groth16 position circuits;
- Rooq's own maker bot (Hyperliquid's book replaces it);
- Rooq's single price relay (the read precompile replaces it).

**First milestone** (scoped by Rooq): one position from a vault note, sealed with Rooq's circuits, filled through our
engine on Hyperliquid testnet.

---

## 11. Open questions for Friday

1. **Hiding individual orders.** Can Rooq's fold circuit carry the batch sum, so only the net order is public?
2. **Keeper readability.** Must hybrid-encrypted records stay readable by risk workers and keepers? Suggested fix: an
   "unreadable record" claim that force-closes at the mark.
3. **Operator keys.** Rotate keeper and risk keys per epoch, deleting old secrets.
4. **Migration.** Rooq's pool is immutable, so moving to post-quantum proofs means a new pool and a move. Gloam has just
   done this.
5. **Who funds the float** before the pool earns fees.
6. **Custody confirmations from Kinetiq:**
   - that ElysiumCoreWriter signs for an agent approved by a HyperEVM contract;
   - that the read precompile shows that account's fills to our Elysium contract.
7. **Audits.** The joint circuits, the engine, custody, and Gloam's post-quantum verifiers (not externally reviewed
   yet).

---

## 12. How others handle jumps and liquidations

*To fill in once we have the list of comparable private-perps teams with real volume.* Our spec already compares
against **Unseen** (unseen.money):
- it charges every open position when a crash outruns its fund (a socialised loss), which we never do;
- it funds Hyperliquid through Relay;
- it caps each account at $50,000 on BTC and ETH.
