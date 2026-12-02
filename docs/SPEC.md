# Cloaked Perps: spec, v0

Private perps on Hyperliquid's order book, from private balances on Elysium. Positions are notes, not ledger rows: no
account builds up a history, and nothing links one position to another or to a wallet.

> Draft, Nov 28 2026. Nothing here is built, tested or audited. Numbers marked *(sim)* are set by the simulation.

## 1. The model in one paragraph

Traders' margin lives as USDC notes in Gloam's vault on Elysium. A Cloaked Perps contract holds **one account on
Hyperliquid** and places every trader's order on Hyperliquid's real book. Hyperliquid's own traders take the other side:
**we never take a side and never bet against anyone.** The account's position on Hyperliquid is the sum of everyone's
positions. Each trader's share of it is a **position note** only they can open. Every position has a **forced stop**
and a **safety deposit**, so one trader's loss is paid by that trader's own money, never by anyone else's.

## 2. The two major risks

Everything below exists to handle these two.

**Risk 1: the circuits.** The proofs are the only thing standing between a note and the money. A bug in them lets
someone claim a position they don't hold, or claim more than it's worth. They must be small, written once, tested
against a reference model, and audited before mainnet.

**Risk 2: one position eating another's.** The Hyperliquid account is shared. If a position closes worse than its own
money can pay, the hole is in everyone's account. The forced stop, the safety deposit, the caps and the backup fund
(sections 5 and 6) exist so that this never reaches another trader.

## 3. Why not just Gloam's circuit

We use Gloam's vault for the money, unchanged: margin comes out of a Gloam USDC note and goes back into one.

We can't use Gloam's circuit for the positions. Gloam's circuit proves one thing: "I own a note of this asset, worth at
least this much, and I'm spending it." That's a balance. A position isn't a balance: what it's worth depends on the
market, the side, the entry, the stop, the funding paid since it opened and whether its stop was hit. No Gloam proof can
check any of that, and Gloam's verifier is fixed on chain. So positions need their own circuit.

What we reuse from Gloam: its hash (Poseidon), its tree and nullifier design, and its key derivation, so a trader's
one signature still opens everything.

**Costs of using Gloam's vault.** A note leaving Gloam's vault pays 0.5%. So Gloam is touched only when money first
comes in (open) and finally goes back out (close). Everything in between (top-ups from the deposit, adding size, moving
the stop) happens inside Cloaked Perps' own tree with no Gloam fee. Gloam's vault holds ~17 USDC today and limits each
deposit (12 HYPE per deposit, 600 HYPE total, read Nov 20): enough for testnet and low launch caps; at scale, raise
them with Gloam.

## 4. A position note

A note commits to: `market, side, size, entry, stopLevel (stored relative to funding, section 7), takeProfit (optional),
deposit, fundingIndexAtOpen, openedAt, owner secret`. It lives in a Merkle tree; spending it reveals its nullifier, never the note.

**What the chain sees at open:** market, side, size (in standard lots), the entry (the batch's fill), the stop
bucket, and the take-profit bucket if one is set. **What it never sees:** who, the deposit, any other position of theirs, or what they do next. It's one
anonymous, one-off entry. It's never a row that builds up.

**Standard lots.** Sizes come in fixed steps (as Eloscape's Split Play does with stakes), so a size doesn't fingerprint
a trader. A large position is several lots, each its own note.

## 5. Stops and the safety deposit

**The stop is mandatory, and it's public in aggregate.** The contract keeps a **stop book**: for each market, side and
price bucket (0.25% steps *(sim)*), the total size whose stop sits there. It shows sizes, never owners. This is the
price of being on a real book: when the price reaches a bucket, the contract must actually close that size on
Hyperliquid, so it has to know the size is there. Anyone may crank it.

**The rule we chose for where a stop may sit:** the trader may lose **at most 80% of their deposit** at the stop, and
the 20%+ left over must cover a sudden gap of **G** past the stop:

```
loss at stop ≤ min(80%, 100% − leverage × G)      of the deposit
G = 5% on BTC and ETH, 8% on SOL, 8% on HYPE      (sim)
```

| Leverage (BTC) | Most a trader can lose at the stop | Left as safety deposit |
|---|---|---|
| 2x | 80% | 20% |
| 5x | 75% | 25% |
| 10x | 50% | 50% |

The interface shows all of it before the trade: "closed at X, you lose at most Y, Z comes back to you if the stop
fills cleanly."

**At the stop:** the bucket's size is closed on Hyperliquid in one order. Each note in the bucket can then claim
`deposit − loss at the bucket's real fill price`. A clean fill means the trader gets the rest of the deposit back. A
gap means the deposit absorbs it.

**Leverage cap: 10x at most on every market at launch**, whatever the market's own cap: 10x on BTC and ETH, 8x on SOL,
5x on HYPE. It's raised only once the pool has a track record.

### Take-profits

A trader may set a take-profit, or none. Two ways, the trader's choice:

- **On the take-profit book (default).** Like the stop book: total size per market, side and price bucket, no owners.
  When the mark reaches a bucket, anyone may crank it and the contract closes that size on Hyperliquid. It fires even
  while the trader is offline. It shows one more price level, in aggregate.
- **Kept private.** The take-profit lives only in the note. The trader's device watches the price and closes when it's
  reached. Nothing extra is public, but it only fires while the device is online.

A take-profit must be on the winning side of the entry and rounds onto a bucket edge toward the entry, so it may fire a
little sooner than asked, never later. Unlike the stop, it doesn't move with funding: it only ever closes a position in
profit, so it never protects anyone else's money. Its fill is at the bucket or better (a gap in the trader's favour is
the trader's).

**What the first simulation says** ([SIM-GAPS.md](SIM-GAPS.md), Binance history 2020 to Oct 2026):

- A stop that fills within ~5 seconds slips far less than 1-minute candles suggest: BTC's worst 1-minute move (28%,
  Jul 26 2021, a single-venue wick) was 3.4% at 5 seconds.
- **BTC and ETH, G = 5%.** Since 2023, BTC's worst move within 5 seconds was 5.4% (Oct 10 2025); every other worst
  day was 2.2% or less. ETH's was 11.5% (Oct 10 2025, a spike on Binance spot) and 7.7% (Feb 3 2025). In 2020–2021
  BTC reached 10.6% (Mar 12 2020). At the 10x cap, G = 5% still lets a trader lose half their deposit at the stop.
  Gaps beyond G are the backup fund's job (section 6).
- **SOL:** up to 27% within 5 seconds (May 19 2021). Raised from G 5% / 10x to **G 8% / 8x**. Still not enough for that
  day, so SOL's caps stay low.
- **HYPE:** 20.3% within 5 seconds on Oct 10 2025 (1-second candles built from Binance perp trades); every other worst
  day 8.1% or less. G 8% / 5x covers every day but that one.
- The figures are Binance's last trade. Hyperliquid's mark price is a median of several sources and moves less in a
  spike, so these are on the safe side.

## 6. When a gap is bigger than the deposit

0. **Per-position cap at launch** (like Unseen's $50,000 per account on BTC and ETH) *(sim)*, on top of the market caps.
1. **The backup fund pays it.** It's funded from trading fees from day one.
2. **Caps keep the fund big enough, read off the public stop book.** A gap of X from a price p fills every stop between
   p and p·(1 − X) near p·(1 − X), and each such position loses at most X − G of its notional beyond its deposit. The
   stop book shows the size in every band, so the contract can check, without seeing a single position:

   ```
   fund ≥ max over bands of  (notional with stops in the band) × (X − G)
   X = the worst 5-second move on record for the market (SIM-GAPS.md)
   ```

   An open that would break it is refused. The caps grow only as the fund grows.

   From the simulations, the worst-placed loss per dollar of exposed positions (X − G) is: BTC 0.4% in today's market
   (5.6% counting March 2020), ETH 6.5% (Oct 10 2025, a Binance spot spike), SOL 0 in today's market (19% counting May
   2021), HYPE 12.3% (Oct 10 2025). With stops spread out, as in the pool simulation, real deficits were far smaller:
   none at all with 5-second fills, in today's market or on any crash day
   ([SIM-POOL.md](SIM-POOL.md)). The rule is for a crowded book, where many stops sit at the same level.
3. **Close-only when the fund is low.** If the fund falls below its target, the market takes only closing orders until
   it's refilled.
4. **No socialized losses.** We never charge one trader for another's gap. If 1–3 ever fail, the market stops and the
   gap is an open debt of the fund, made public. That is the line Unseen's design crosses (it charges every position)
   and we don't.

## 7. Funding: stops that move with it (no expiry)

Hyperliquid charges funding on the account's net position. Inside, each side pays its share through a public running
total per market and side (funding owed per lot, as Unseen's `PoolFunding` keeps it). A note carries the total at open
and pays the difference when it closes.

Funding slowly eats a deposit, and nobody can watch a hidden deposit shrink. So the stop moves with funding instead:
every long in a market pays the same funding per lot, whenever it opened, so a note stores its stop relative to the
funding total at open:

```
stored level = stop price − funding total at open        (longs; mirrored for shorts)
stop fires when  mark ≤ stored level + funding total now
```

The stop book is keyed by stored level, and the whole book shifts with the public funding total. Paying funding moves
a stop closer (like a liquidation price creeping on any exchange), earning it moves the stop away. **Positions never
expire.** A trader whose stop has crept too close tops up: old note + more USDC in, new note with a lower stop out,
one proof.

## 8. What each proof checks

| Proof | Checks |
|---|---|
| **Open** | A Gloam USDC note is spent; a position note is created whose deposit, leverage and stop obey section 5; the stop book and totals move by exactly the note's size |
| **Close** | The note is in the tree and unspent; its stop level (shifted by funding) hasn't been hit since `openedAt`; payout = deposit + PnL at the close fill − funding − fees; a USDC note for the payout is created |
| **Claim after stop** | Same, but the payout uses the bucket's real fill price, and it may be zero |
| **Claim after take-profit** | Same, with the take-profit bucket's real fill price; the note's take-profit bucket was reached and its stop wasn't, before it |
| **Roll / add** | Close and open in one proof |

Every proof is checked against a plain reference model of the same rules (in TypeScript) on thousands of random cases.

## 9. Reaching Hyperliquid

What Kinetiq has announced (docs read Nov 28; ships in an ArbOS upgrade "about four weeks after mainnet", i.e. around
early December; no address or ABI published yet):

- **Read precompile:** order books, mark/oracle prices, balances and positions of any Hyperliquid account, from an
  Elysium contract, ~150–350 ms fresh. Attested by Elysium's sequencer, not proven by HyperCore.
- **ElysiumCoreWriter:** a Hyperliquid account is bound to our contract and approves an agent key (trade only, no
  withdrawals). Our contract emits order intents; a keeper signs them as the agent and places them (~100 ms). Results
  come back by an optional callback, not atomically. **The position and margin live in that Hyperliquid account, never
  on Elysium.**
- **No direct money path.** No Elysium → Hyperliquid transfer is documented. The route is Elysium → HyperEVM (~24 h
  challenge period) → Hyperliquid. Back the other way is about a minute.

So for Cloaked Perps:

**Orders.** One Hyperliquid account for the pool, bound to our contract. Each batch is one net intent; opposite orders
cross inside at the mid, as Unseen does.

**Our own keeper.** The agent key can trade the pool's account, so "no key can trade" doesn't hold as on HyperEVM
(though, with HyperEVM custody, no key can withdraw). Our
keeper signs only intents our contract emitted, and the contract checks every fill against its own position read back
through the precompile. A wrong fill stops the market (close-only).

**Custody on HyperEVM (Kinetiq's answer, Nov 30).** An Elysium contract can't own a Hyperliquid account: Elysium isn't
in Hyperliquid's validator set the way HyperEVM is. Kinetiq's recommended setup, which we adopt:

- A small **custody contract on HyperEVM** owns the pool's Hyperliquid account through HyperEVM's CoreWriter. No key
  can withdraw from that account: only the custody contract's own code moves money out.
- The custody contract **approves the trading agent** tied to our Elysium contract. Elysium does the trading (orders
  and other supported actions through ElysiumCoreWriter and that agent); HyperEVM holds the money. The agent can
  trade, never withdraw.
- **Money out goes to one place:** the custody contract only sends USDC back to our Elysium pool, through the
  canonical bridge. Because the destination is fixed in code, anyone may trigger a transfer: no trusted key, and a
  stolen keeper key can't redirect a dollar.
- **Deposits on either chain:** USDC sent to the custody contract on HyperEVM goes straight into the Hyperliquid
  account; USDC from Elysium first crosses the canonical bridge to HyperEVM, then goes into the same account.

What this removes: the Hyperliquid account's master key, which was the biggest custody risk (whoever held it could
withdraw the float). What stays: the agent, trade-only, signed by Kinetiq's managed signer or our own keeper.

| | Before | With HyperEVM custody |
| --- | --- | --- |
| Pool's Hyperliquid account | A normal account; its master key can withdraw | Owned by the custody contract; no key can withdraw |
| Agent | Trade-only key | Same |
| Money out | Whoever holds the master key | Only back to our Elysium pool, by code |

The custody contract does four things and nothing else:
1. owns the account (it's the account, as a HyperEVM contract calling CoreWriter);
2. approves the agent (and can rotate it, behind a timelock, if a key leaks);
3. moves USDC between its HyperEVM balance and the Hyperliquid account;
4. sends USDC to the Elysium pool over the canonical bridge, nowhere else.

*Still to confirm with Kinetiq:* that ElysiumCoreWriter signs for an agent approved by a HyperEVM contract (so our
Elysium contract trades an account it doesn't own), and that the read precompile shows that account's fills,
positions and balance to our Elysium contract (the float rule and fill checks need them).

On testnet, KeeperCore already has this shape (orders out as intents, an agent places them), so the move is: deploy the
custody contract on HyperEVM testnet, make it the pool's Hyperliquid account, approve the agent from it, and point
`HL_ACCOUNT` at it.

**Built (Dec 2): `contracts/custody/PoolCustody.sol`**, with tests (`test/custody.test.ts`) and a deploy script
(`npm run deploy:custody`, [TESTNET.md](TESTNET.md) step 6). How each of the four duties works:

| Duty | Who | Rule |
| --- | --- | --- |
| Approve an agent | Admin proposes, anyone approves | A new agent waits 2 days (at least 1). The first one, set at deploy, needs no wait. |
| Revoke an agent | Admin | At once: the name is handed to an address nobody holds a key for. |
| USDC into the account | Anyone | Everything the contract holds that isn't owed to the pool. Through Circle's CoreDepositWallet, or USDC's system address. |
| USDC out of the account | The operator, or anyone once the account holds no position | Never below 15% of open notional beyond what HyperCore says is withdrawable. Every release in a block counts against one reading, since HyperCore's state lags by a block. |
| USDC to the pool | Anyone, paying the bridge fee | Only what was released, only to the pool (and refunds to the pool). |

HyperCore runs actions after the block and drops refused ones silently, so the contract never relies on an action's
result: approvals can be sent again, and amounts are bounded from the read precompiles (withdrawable, margin summary)
before asking. A stolen operator key can only move money to the pool. A stolen admin key can propose an agent, which
anyone watching has 2 days to see, and can revoke agents.

**Found on testnet (Dec 2, `npm run probe:hyperevm`, from the chains themselves):** Elysium's USDC is bridged from
HyperEVM's USDC (`0x2B33…D8Ab`, 6 decimals) through the canonical bridge, whose router on HyperEVM is `0x1aAE…7C45`.
HyperCore links its USDC (token 0, 8 spot decimals) to Circle's CoreDepositWallet (`0x0B80…C206`), so deposits go
through its `deposit(amount, dex)`, which `PoolCustody` already supports.

*Still to check, live (`npm run trial:custody`, about 2 USDC):* HyperCore accepting an agent approval from a contract
account naming an address that's a user itself, the agent's orders for the account, the release route back to
HyperEVM, and the bridge's fee and delivery.

**Collateral: a float, never a per-user bridge.** The pool keeps a buffer of USDC already in its Hyperliquid account.
Margin notes stay on Elysium; the buffer backs them on Hyperliquid. The buffer is topped up in bulk, one transfer for
everyone, sized ahead of demand so nobody waits 24 hours: Elysium → canonical bridge → the custody contract on
HyperEVM → the Hyperliquid account. Payouts come back the other way (account → custody contract → Elysium pool) in
about a minute.

**How big** ([SIM-POOL.md](SIM-POOL.md)): margin at 10x on the net of everyone's positions, plus the account's worst
fall within any 24 hours. In the pool simulation (65% of traders long, 10x at most) that came to **9–12% of open
interest** in today's market, and up to **14%** in the worst months on record (BTC, March 2020; SOL, May 2021). So $1M
of open positions needs about $120k to $150k on Hyperliquid. The float caps open interest: an open that would push the requirement past the float
is refused. *Open: who funds the float before the pool has fees.*

**Prices** for the stop book and for checking stops come from Hyperliquid's mark through the read precompile. Nobody
reports a price; the sequencer attests it.

## 10. Plan

1. **Simulation** (first, no contracts): real BTC, ETH, SOL and HYPE history, including the crash days and long funding
   streaks. It sets G, the bucket size, the leverage caps, the per-position cap and the fund target. *First pass done:
   [SIM-GAPS.md](SIM-GAPS.md) and [SIM-POOL.md](SIM-POOL.md). Still open: the bucket size, the per-position cap, and
   a crowded-book run (stops clustered at round numbers).*
2. **Reference model**: the rules above as plain code, the source of truth for the circuits.
3. **Circuits + contracts on Elysium testnet**: notes, stop book, backup fund, trading Hyperliquid testnet through
   KeeperCore. *Done; see [TESTNET.md](TESTNET.md).*
4. **HyperEVM custody** (section 9): the custody contract on HyperEVM testnet owns the pool's Hyperliquid account and
   approves the agent; money out only to the Elysium pool. *Contract, tests and deploy script built; testnet deploy
   next.*
5. **Hyperliquid through ElysiumCoreWriter**: when the precompiles (or their testnet) are available, replacing
   KeeperCore.
6. **Hidden stops** (section 12), after the contract split.
7. **Audit** of the circuits and contracts, then mainnet with low caps.

## 11. What stays public, stated plainly

- Each position's market, side, size in lots, entry, stop bucket and take-profit bucket (if on the book; after section
  12, only a coarse band), as an anonymous
  one-off entry.
- The stop book and the take-profit book (sizes per price bucket) and the account's total position on Hyperliquid.
- That margin came from Gloam's vault.

What doesn't: who holds anything, how much they deposited, and which positions belong together.

## Observations (Dec 2, not acted on)

Read against the two rules (section 2) while comparing with other private perps. Recorded only; nothing is changed.

- **A batch with no answer freezes its market.** One batch flies at a time, and nothing times it out. If `onFill`
  never comes, every later stop, close and open in that market queues behind it. A timeout that anyone can call,
  settling from the pool account's real position read through the precompile, would close it, and fills would no
  longer rest on the keeper's word.
- **The backup fund has no floor in `claim`.** `fund += closeFee - deficit` can go below zero, and the payout is
  then drawn from the pool's USDC, which is other traders' margin. Section 6.4 says a gap past the fund is a public
  debt instead. Breaks risk 2 as written.
- **Firing needs a signer, not just a crank.** Bands and `fire` cover our keepers being down, but a fired stop only
  closes anything once an agent places it on Hyperliquid. More than one approved agent (Kinetiq's signer, our keeper,
  a spare), and the custody contract's own CoreWriter as a last resort, would cover a signer outage.
- **A live market's settings can change under open positions.** `listMarket` on a listed market can change
  `bucketWidth`, `bandWidth` and `K`, which moves where existing stops sit. Locking those once a market is live,
  with only caps changeable, would close it.
- **Worth doing later:** interrupted actions that resume after a closed tab and are never sent twice (checked against
  the chain first), and receipts anyone can check in their own browser (as Cloak's `CloakReceiptCheck`). Passkey
  accounts wait on the Turnkey partnership.

## 12. Hidden stops (planned, not built)

Today each position's stop and take-profit sit on a public board, so anyone can fire them, but anyone can also see
them. A public stop with a public size gives away a lower bound on the deposit, and a trader's habitual stop and
take-profit can link their positions. This section hides them from the public without slowing closes and without
weakening isolation.

### The locked box

- At open, the trader's device encrypts `(stop, take-profit, salt)` and posts it with the order. It's encrypted
  separately to each keeper's key, so any keeper can read it and a lost key blocks nothing. It lives on chain, so a
  keeper that restarts rebuilds the whole stop book from the chain alone.
- The order carries `stopCommit = Poseidon(stop, tp, salt)` instead of the plain stop.
- The `open` proof checks the safety rules (leverage cap, loss at the stop, gap allowance, safety deposit) against the
  hidden stop and proves the commitment matches. Isolation holds exactly as before.
- No 2-of-3 threshold key for now. Running keepers hold the decrypted stops in memory anyway, as an exchange's
  matching engine does, so a hacked keeper leaks them either way; what a threshold would add is availability, and
  separate encryption to each keeper gives that without a key-splitting setup. Revisit if independent operators run
  keepers.

### Firing is a reveal, not a proof

- When the mark crosses a stop, a keeper sends `(stop, tp, salt)`. The contract recomputes the commitment and checks
  the mark is past the level: one hash per position, no proving, as fast as firing a public cell today.
- Many fires go in one transaction and net into the next batch.
- The commitment stops a keeper firing a position at a level the trader didn't set.
- Take-profits: the owner fires their own (they want to), and keepers can too.

### The band, and its edge

- The `open` proof also outputs a band: a public price range the stop lies in, about 1–2% wide for BTC and ETH, wider
  for HYPE (capped at 5x). Example: stop $91,000, band $90,000–$92,000. The public sees "a stop somewhere in
  $90k–$92k", which isn't enough to hunt a level.
- The contract caps total size per band (the backup fund rule already counts stops in bands), so a stack of stops
  firing at once can't gap Hyperliquid past the safety deposits.
- **While the price is inside the band, only keepers fire**, at the exact stop. Nobody else can touch the position.
- **Once the price is past the band's far edge** (below $90,000 for that long), the stop has certainly been crossed,
  so **anyone** can fire the position at the market price. No secret is needed: the band is public. This is the
  safety net for the day our keepers fail: backup keepers run our code, so one bad update can take them all down
  together.
- Whoever fires past the edge gets a small reward from the position, as liquidation bots are paid on lending apps, so
  bots watch. Keepers normally fire first anyway.

| | The stop fires at |
| --- | --- |
| Keepers working (normal) | the exact stop, $91,000 |
| Keepers down, with the edge rule | about $90,000, a bit late |
| Keepers down, no edge rule | nothing fires until a keeper is back: $88k, $85k, $80k… |

### Who pays for a late stop

The trader, from their own deposit: never us, never other traders. At open, the safety deposit is checked against
the loss at the band's **edge**, not at the stop.

Example: BTC $100,000; deposit $1,000; 0.1 BTC long (10x), so every $1,000 BTC falls costs $100. Stop $91,000, band
$90k–$92k. Loss at the stop is $900; loss at the edge is $1,000; the deposit covers it, so the open is allowed. If it
didn't, the page offers three ways: deposit a bit more, a slightly smaller position, or a stop a bit closer. (The
existing gap allowance comes on top; left out here for simple numbers.)

- Normal day: the stop fires at $91,000, the loss is $900, and the other $100 comes back at claim.
- Bad day: keepers are down and it fires at about $90,000; the loss is about $1,000, the deposit and nothing more.

Nothing is subtracted and there's no fee: the extra is a security deposit only lost if our keepers fail. The page
already picks the stop automatically; with bands it picks it about 1% closer for BTC. The cost of the band is that its
width comes out of the room before the deposit runs out, which is why bands stay narrow.

Every exchange works this way: a stop is a trigger, not a guaranteed price, and fills worse when the price jumps past
it. Ours has a guaranteed limit: never past the band's edge. The tester guide says so plainly.

*Later (mainnet):* when a stop is fired past the edge, meaning our keepers missed it, the backup fund refunds the
trader the difference between their stop and the fill. That keeps our word on the stop even when our tech fails, at
a small cost to the fund on rare days. Decide once we see how often keepers miss.

### Keepers and speed

- Run two or three keepers, on different servers and providers. They fire every stop at its exact price day to day.
- Forced closes don't wait for the next batch: a partial fill on fires is resent at once at a wider limit rather than
  queued.
- Until ElysiumCoreWriter ships, the keeper's price feed is the bottleneck: feed the mark fast and fire on it at once.

### What we can then claim

Nobody public sees who traded, how much they put in, how leveraged they are, or where their stop is, and one trader's
loss never reaches another's, even if every keeper we run goes down. Our keepers see exact stops, as an exchange does,
and could in principle trade ahead of them; we say so rather than claim "fully private". The band still shows
clusters of stops; for BTC and ETH the pool is small next to Hyperliquid's liquidity, so hunting them is expensive.
Each order's size and direction stay public (the batch needs them), and so does each stop's band (the risk caps need
it).

### Costs and order of work

- Keepers see the exact stops. One on-chain hash per fired position. A slightly bigger `open` proof: a little slower to
  open, no slower to close. New proving keys and verifiers.
- Order: launch testnet as it is (public stops) → split the contract (about 150 bytes of room left) → build hidden
  stops: the commitment, band and encrypted memo in `open`, reveal-to-fire, the band-edge backstop with its reward,
  and immediate resend on fires.
