# Cloaked Perps: spec, v0

Private perps on Hyperliquid's order book, from private balances on Elysium. Positions are notes, not ledger rows: no
account builds up a history, and nothing links one position to another or to a wallet.

> Draft, Nov 28 2026. Nothing here is built, tested or audited. Numbers marked *(sim)* are set by the simulation.

## 1. The model in one paragraph

Traders' margin lives as USDC notes in Gloam's vault on Elysium. A Cloaked Perps contract holds **one account on
Hyperliquid** and places every trader's order on Hyperliquid's real book. Hyperliquid's own traders take the other side:
**we never take a side and never bet against anyone** (the house only holds a fired stop for the moments it takes
to sell it). The account's position on Hyperliquid is the sum of everyone's
positions. Each trader's share of it is a **position note** only they can open. Every position has a **forced stop**:
a trigger, as on every exchange. A jump past it is paid from that position's deposit; only a loss past the whole
deposit is the backup fund's, never another trader's.

## 2. The two major risks

Everything below exists to handle these two.

**Risk 1: the circuits.** The proofs are the only thing standing between a note and the money. A bug in them lets
someone claim a position they don't hold, or claim more than it's worth. They must be small, written once, tested
against a reference model, and audited before mainnet.

**Risk 2: one position eating another's.** The Hyperliquid account is shared. If a position closes worse than its own
money can pay, the hole is in everyone's account. The forced stop closed at its price, the house, the caps and the backup fund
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

## 5. Stops: a trigger, as on every exchange

**The stop is mandatory, and it's public in aggregate.** The contract keeps a **stop book**: for each market, side and
price bucket (0.25% steps *(sim)*), the total size whose stop sits there. It shows sizes, never owners. This is the
price of being on a real book: when the price reaches a bucket, the contract must actually close that size on
Hyperliquid, so it has to know the size is there. Anyone may crank it.

**The rule, in one line: a stop is the trader's risk; a jump past the whole deposit is ours.** The mandatory stop is
there for one reason, to stop one trader's loss reaching anyone else's money. It is not a guaranteed price.

**Where a stop may sit:** the trader may lose **at most 80% of their deposit** at the stop (fees included), and the
deposit must still hold a **gap allowance G** past the stop, so a normal jump is paid from the trader's own money:

```
loss at stop ≤ 80% of the deposit
loss at stop + G × the position's value ≤ the deposit
G: BTC 2%, ETH 3%, SOL 3%, HYPE 6%
```

At 10x on BTC the two rules meet (20% of the deposit is a 2% move); at lower leverage the 80% rule binds.

How close that puts the stop, against where Hyperliquid itself would liquidate the same position (BTC at $60,000, a
$10,000 position; Hyperliquid's BTC maintenance margin is 1.25%):

| Leverage | Hyperliquid liquidates at | Our furthest stop | How far toward Hyperliquid's liquidation |
|---|---|---|---|
| 2x | $30,750 | $36,009 | 82% |
| 5x | $48,750 | $50,422 | 85% |
| 10x | $54,750 | $55,226 | 91% |

(For a while, stops closed at exactly their price and the fund took every gap. That made the stop a free option: a
trader with a tight stop, hedged elsewhere, profits from a crash that the fund pays for. It was dropped on Dec 3.)

**At the stop.** The moment the price reaches the bucket, anyone may fire it. Every position in it closes at the
bucket's price (the stop, shifted by funding, section 7), **or at the mark if the market has already jumped past it**,
and each can claim at once. The **house** takes the positions over and sells them on Hyperliquid on its own lane,
straight away, apart from everyone's voluntary orders.

- **A jump past the stop is the trader's,** paid from that position's deposit, as on Hyperliquid, Binance or Bybit.
  Example: a BTC long at $60,000, deposit $6,000 (10x), stop $57,000; BTC jumps from $57,200 straight to $55,500.
  The stop fires at $55,500: a $4,500 loss from the $6,000 deposit, $1,500 back. The fund pays nothing.
- **A loss past the whole deposit is the fund's.** Same trade, but BTC jumps straight to $53,000: a $7,000 loss. The
  trader loses the $6,000 deposit, never more; the backup fund pays the other $1,000 (`claim`'s deficit). Nobody
  else's position is touched.
- **The house's own slippage** below the mark when it sells is the fund's, and small.
- We can only take from **that position's** deposit: a trader's other notes are private and unlinked.

The interface says it before the trade: "Your stop is a trigger: in a fast market it can fill past your stop, and the
jump comes out of this position's deposit. You never lose more than you deposited."

A slow signer or keeper now costs mostly the trader (a later fire is a worse price), as a slow fill does anywhere.
Several signers (Kinetiq's, ours, a spare, and PoolCustody's own CoreWriter as a last resort) keep that small for both
the trader and the fund.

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
little sooner than asked, never later. Unlike the stop, it doesn't move with funding. Like the stop, it closes at
exactly its bucket's price, and the house sells it.

**What the first simulation says** ([SIM-GAPS.md](SIM-GAPS.md), Binance history 2020 to Oct 2026):

- A stop that fills within ~5 seconds slips far less than 1-minute candles suggest: BTC's worst 1-minute move (28%,
  Jul 26 2021, a single-venue wick) was 3.4% at 5 seconds.
- **BTC and ETH.** Since 2023, BTC's worst move within 5 seconds was 5.4% (Oct 10 2025); every other worst day was
  2.2% or less. ETH's was 11.5% (Oct 10 2025, a spike on Binance spot) and 7.7% (Feb 3 2025). In 2020–2021 BTC
  reached 10.6% (Mar 12 2020). These set what the house can lose per dollar of stops in a band (section 6).
- **SOL:** up to 27% within 5 seconds (May 19 2021); 5.25% since 2023. Capped at 8x.
- **HYPE:** 20.3% within 5 seconds on Oct 10 2025 (1-second candles built from Binance perp trades); every other worst
  day 8.1% or less. Capped at 5x.
- The figures are Binance's last trade. Hyperliquid's mark price is a median of several sources and moves less in a
  spike, so these are on the safe side.

## 6. When the market gaps past a stop: the house and the backup fund

0. **Per-position cap at launch** (like Unseen's $50,000 per account on BTC and ETH) *(sim)*, on top of the market caps.
1. **The trader pays the jump, the fund only past the deposit.** A stop the market jumped past closes at the mark, and
   that position's deposit pays the jump. Only what's past the whole deposit, and the house's own slippage below the
   mark, is the backup fund's. The fund takes every trading fee from day one, and the house's gains when a fill is
   better than the mark.
2. **Caps keep the fund big enough, read off the public stop book.** A gap of X from a price p fills every stop between
   p and p·(1 − X) near p·(1 − X), and the house loses at most X of each one's notional. The stop book shows the size in
   every band, so the contract can check, without seeing a single position:

   ```
   fund ≥ max over bands of  (notional with stops in the band and its larger neighbour) × X
   X = the worst 5-second move since 2023 for the market (SIM-GAPS.md), less G, the part the deposit pays:
       BTC 5.5% − 2% = 3.5%, ETH 11.5% − 3% = 8.5%, SOL 5.25% − 3% = 2.25%, HYPE 20.35% − 6% = 14.35%
   ```

   An open that would break it is refused. The caps grow only as the fund grows. With $100,000 in the fund, about $1.8M
   of BTC stops can sit in one pair of bands. With stops spread out, as in the pool simulation, the house's real
   losses were far smaller ([SIM-POOL.md](SIM-POOL.md)). The rule is for a crowded book, where many stops sit at the
   same level.
3. **The house's own losses are its own.** Partial fills and late answers from Hyperliquid also land with the house
   (section 9), which sells them back; its gains and losses go to the fund, never to a trader.
4. **No socialized losses.** We never charge one trader for another's gap. If the fund ever goes below zero (a move
   past the worst on record), every market stops opening until it's refilled, and the shortfall is public. Nothing is
   taken from anyone's notes. That is the line Unseen's design crosses (it charges every position) and we don't.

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

**Kinetiq's announcement (Dec 10).** The precompiles go to testnet "in the coming days", with documentation for
builders and traders. The same upgrade cuts native bridging from 24 hours to **1 hour**, "with the ability to execute
instant bridges as well" (no mechanism or fee given yet). Checked on chain Dec 11: both networks are still on ArbOS 61,
with nothing at HyperEVM's precompile addresses, so none of it is live yet. See [PRECOMPILES.md](PRECOMPILES.md).

So for Cloaked Perps:

**Orders.** One Hyperliquid account for the pool, bound to our contract. Each batch of voluntary orders is one net
intent; opposite orders cross inside at the mid, as Unseen does. Stops don't batch: firing one closes its positions
at their price at once, and the house sends its own intent to sell them (section 5).

**How the contracts map onto it (Dec 2).** The pool talks to Hyperliquid through one interface, `IHyperCore`, already
in ElysiumCoreWriter's shape:

| `IHyperCore` | On Elysium | On testnet today (`KeeperCore`) |
| --- | --- | --- |
| `markPx`, `cumulativeFunding`, `accountValue` | the read precompile (sequencer-attested, stamped with the HyperCore block; the adapter refuses a stale one) | the keeper's feed, refused after 3 minutes |
| `placeOrder(asset, isBuy, lots, limit, cloid)` | an intent to ElysiumCoreWriter; `cloid` is the intent's nonce | an `OrderIntent` event the keeper places |
| `onFill(cloid, lots, px)` | the opt-in callback (we prefund its gas escrow); idempotent by `cloid` | the keeper's `report` |

The pool never assumes an intent filled. It waits for the answer, takes each answer once (by `cloid`), and books
anything Hyperliquid did that no order took to the house. So moving to Elysium is a new adapter contract behind
the same interface, with no change to the pool. If an answer is ever lost, anyone can give up on a batch after 2
minutes, and a late answer still lands with the house.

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
everyone, sized ahead of demand so nobody waits for the bridge (24 hours today, 1 hour after the upgrade): Elysium → canonical bridge → the custody contract on
HyperEVM → the Hyperliquid account. Payouts come back the other way (account → custody contract → Elysium pool) in
about a minute.

**How big** ([SIM-POOL.md](SIM-POOL.md)): margin at 10x on the net of everyone's positions, plus the account's worst
fall within any 24 hours. In the pool simulation (65% of traders long, 10x at most) that came to **9–12% of open
interest** in today's market, and up to **14%** in the worst months on record (BTC, March 2020; SOL, May 2021). So $1M
of open positions needs about $120k to $150k on Hyperliquid.

**With the 1-hour bridge, the float barely shrinks** ([SIM-POOL-1H.md](SIM-POOL-1H.md), `REFILL_HOURS=1 npm run
sim:pool`). Most of it is the margin itself, not the cushion for the refill wait:

| | 24-hour refill | 1-hour refill |
| --- | --- | --- |
| Today's market, Jan 2023 to Oct 2026 (BTC, ETH, SOL, HYPE) | 9.3–12.4% | 8.7–10.9% |
| Worst months on record | up to 14.2% (SOL, May 2021) | up to 13.2% (BTC, March 2020) |

The margin at 10x on the net is about 10% of the net by itself. What the 1-hour bridge buys is speed of refill, not a
smaller float: the pool can run closer to its cap and top up within the hour, without paying Relay's 0.15%. To shrink
the float itself, the pool's account would have to run above 10x on its net, which is more risk, not less.

The float caps open interest: an open that would push the requirement past the float
is refused. *Open: who funds the float before the pool has fees.*

**When the float runs short: top up through Relay in seconds (Dec 11).** The float stays the main path. It's
instant, costs nothing per trade, and needs no outside party. But when demand outruns it (a rush of opens, or a big
move eating the cushion), waiting a day for the canonical bridge would mean refusing opens. Relay closes that gap.
It's the bridge Unseen uses for its own Elysium → Hyperliquid funding ("then through Relay's bridge", unseen.money/docs).

Measured on Relay's live API (Dec 11, `api.relay.link/quote`). Relay lists Elysium (99901), HyperEVM (999) and
Hyperliquid (1337), and delivers straight into a Hyperliquid account, with no HyperEVM hop:

| Route | $1,000 | $50,000 | $250,000 | Time (Relay's estimate) |
| --- | --- | --- | --- | --- |
| Elysium USDC → Hyperliquid USDC | $1.52 fee (0.15%) | $75 (0.15%) | $375 (0.15%) | ~1 s |
| Hyperliquid USDC → Elysium USDC | $0.22 (0.02%) | $10 (0.02%) | n/a | ~1 s |

Capacity: Relay refused $1M ("Max amount is $978,790 USD. Liquidity is temporarily limited."), so a single top-up
is good to about $250k–$900k today. Above that, split it or fall back to the canonical bridge.

How it fits custody:
- **In (Elysium → the pool's Hyperliquid account): allowed, as an emergency top-up.** The recipient is the custody
  contract's own Hyperliquid account, so the money lands where the canonical route would have put it, a day sooner.
  The trust is different, though. Relay's order (recipient, amount) is made off-chain, so the Elysium pool can't
  check on-chain that a Relay deposit is addressed to our account. So: a keeper requests the quote; the pool pays
  only to Relay's deposit contract; each top-up has a size cap and a rate limit (a day's worth of float at most);
  and the pool books it as "in transit" until the account's balance, read back through the precompile, shows it
  arrived. A wrong quote loses at most one capped top-up, never the float.
- **Out (Hyperliquid → Elysium): stays on the canonical route.** The custody contract's guarantee is that money
  leaves only for our Elysium pool, by code. A Relay withdrawal would have to trust an off-chain order for the
  recipient, which breaks that guarantee. The canonical way back is already about a minute.
- **Fees:** 0.15% on a top-up is paid by the pool, not by the trader who triggered it. It's a cost of running short,
  and it's the signal to raise the standing float.

Rule of thumb: keep the float sized for normal days (the 9–14% above); use Relay for spikes; once the pool has steady
volume, move top-ups back to the canonical bridge in bulk, a day ahead. After the upgrade, "an hour ahead" is enough,
and Relay is needed only for spikes that can't wait an hour. If Kinetiq's "instant bridges" turn out to be native and
cheap, they replace Relay for top-ups. Check their fee and trust model when the docs land.

### Instant execution: the funding ladder (Dec 11)

**The rule: a trade never waits for a bridge.** An order goes Elysium → intent → agent → Hyperliquid's book
(~100 ms, per Kinetiq), against money already sitting in the pool's Hyperliquid account. Bridges only ever refill that
money in the background, early enough that it never runs out. So the question isn't "how fast is the bridge" but
"how early must each refill start", and that comes from how fast the account's need can rise while a refill is on its
way.

**How fast the need can rise** ([SIM-LADDER.md](SIM-LADDER.md), `LADDER=1 npm run sim:pool`; the need is margin at
10x on the net, less the account's PnL; the largest rise within each route's door-to-door time, relative to open
interest):

| | Within 3 min (Relay) | Within 90 min (1-hour bridge) | Within 25 h (today's bridge) |
| --- | --- | --- | --- |
| BTC, ETH (2023–2026) | 1.6–2.5% | 3.9% | 5.4–5.8% |
| SOL | 3.6% | 5.3% | 6.7% |
| HYPE | 6.2% | 9.4% | 11.0% |
| Worst crash months (2020, 2021, Oct 2025) | up to 5.2% | up to 8.0% | up to 10.1% |

**The ladder.** The keeper watches the spare float (the account's value less what the float rule needs) every block,
per market's share, and climbs one rung at a time:

| Spare float (share of open interest) | What happens | Lands in | Cost |
| --- | --- | --- | --- |
| Above the 90-min rise (BTC/ETH 5%, SOL 6%, HYPE 10%) | Nothing. Every open fills at once | — | — |
| Below it | **Native bridge refill**, in bulk, back to the target | ~1 hour (24 h until the upgrade, so trigger at the 25-h column) | Gas only |
| Below the 3-min rise (BTC/ETH 3%, SOL 4%, HYPE 7%) | **Relay top-up** too, capped and rate-limited (above) | ~1 minute | 0.15% |
| Zero | **Side-aware cap.** Opens that would add to the net wait or are refused (`FloatShort`). Closes, and opens on the other side of the net, still fill at once | — | — |

Trades stay instant on every rung except the last, and on the last only for orders that would add to the risk. Built
(Dec 11): the float rule binds only an open that adds to the net Hyperliquid must margin, so a trade that lowers it
always goes through, even with the float short (`CloakPerps.open`, tested in `test/guards.test.ts`).

**Getting paid out instantly.** A close fills on Hyperliquid at once. The money comes back to the trader from the
pool's Elysium side: losers' deposits never leave Elysium, so they cover winners first. When winners outrun that, the
custody contract releases USDC from the Hyperliquid account to the Elysium pool (about a minute, on the canonical way
back; Relay is never used for money out). A trader whose payout waits on that minute still has the position closed
and the price locked; only the USDC note arrives a minute later. The keeper keeps the Elysium side topped up the same
way, by its own thresholds, so this is rare.

**When something on the trading path fails:**

| Failure | Fallback |
| --- | --- |
| Our keeper is down | A second agent (Kinetiq's managed signer, the registrar) approved on the same account. The intent stream is open, so any watcher can see a stalled batch |
| Hyperliquid doesn't answer a batch | Anyone settles it as filled 0 after `BATCH_TIMEOUT` (2 min): opens refunded, closes reopened. A late fill still lands with the house |
| Hyperliquid fills less than sent | Whole orders in turn, the rest refunded; the sliver goes to the house and is sold back |
| Prices stale (precompile older than its bound) | The adapter refuses the read: no new opens, nothing fills at a stale price. Stops wait for a fresh mark |
| A fill that doesn't match the account (misreport, or someone trading it) | `reconcile()` puts the market close-only |
| Relay refuses or caps a top-up (it capped at ~$979k on Dec 11) | Split it, then the native bridge; the side-aware cap holds meanwhile |
| Kinetiq's "instant bridges" ship | They take Relay's rung if native and cheap; Relay stays as the backup |

**Today vs after the upgrade.** Today (keeper mode on testnet, 24-hour bridge): the same ladder, with the native
rung triggered at the 25-h column. After the upgrade: the 90-min column, so the standing float can sit about 2–3
points of open interest lower, and Relay is used only in genuine spikes.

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
6. **Hidden stops** (section 12: sealed to price levels, unreadable by anyone, us included, before the market
   reaches them). *The split is done (Dec 2): CloakPerps 14.3 kB and PerpsBatches 18.5 kB, both
   under the 24.6 kB limit, sharing one storage (PerpsState).*
7. **Audit** of the circuits and contracts, then mainnet with low caps.

The order of work from here, for the CloakxRooq build against Unseen, is section 13.

## 11. What stays public, stated plainly

- Each position's market, side, size in lots, entry, stop bucket and take-profit bucket (if on the book; after section
  12, only a coarse band until the market reaches the stop's level), as an anonymous
  one-off entry.
- The stop book and the take-profit book (sizes per price bucket) and the account's total position on Hyperliquid.
- That margin came from Gloam's vault.

What doesn't: who holds anything, how much they deposited, and which positions belong together.

## Observations (Dec 2)

Read against the two rules (section 2) while comparing with other private perps. The full review of every function
followed: [SECURITY.md](SECURITY.md).

- **A batch with no answer freezes its market.** *Fixed:* `expireBatch`, anyone, after 2 minutes; a late fill is the
  house's. Settling from the account's real position through the precompile waits for ElysiumCoreWriter.
- **The backup fund has no floor in `claim`.** *Corrected on review:* a claim with a deficit pays its owner zero and
  nobody else; the deficit only records the hole the gap already left in the Hyperliquid account. Below zero, every
  market stops opening (section 6.4 as written). Nothing is drawn from other traders' notes.
- **Firing needs a signer, not just a crank.** Bands and `fire` cover our keepers being down, but a fired stop only
  closes anything once an agent places it on Hyperliquid. More than one approved agent (Kinetiq's signer, our keeper,
  a spare), and the custody contract's own CoreWriter as a last resort, would cover a signer outage.
- **A live market's settings can change under open positions.** *Fixed:* the asset, `K`, cell and band widths are
  locked once listed, and the fee can only go down.
- **Worth doing later:** interrupted actions that resume after a closed tab and are never sent twice (checked against
  the chain first), and receipts anyone can check in their own browser (as Cloak's `CloakReceiptCheck`). Passkey
  accounts wait on the Turnkey partnership.

## 12. Hidden stops: sealed until the price reaches them (planned, not built)

Today each position's stop and take-profit sit on a public board, so anyone can fire them, but anyone can also see
them. A public stop with a public size gives away a lower bound on the deposit, and a trader's habitual stop and
take-profit can link their positions.

The aim (Dec 15): **nobody can read a stop before the market reaches it.** Not the public, not our keepers, not Rooq's
operators. A stop still fires at its exact price, firing needs no one's permission, a stop still fires if every
operator is down, and nothing in it falls to a quantum computer.

### Why the operator usually sees every stop

Something has to compare each stop with the price. On every exchange, and at Unseen, that's the operator's server,
so it holds every stop in the clear. This section's first draft did the same with our keepers. The way out is to not
compare in secret at all: seal each stop so that it **can only be opened once the price has reached it**, and then let
anyone compare.

### Price-level keys

- Each market's prices are cut into **levels**: its cell edges (BTC's are $150 apart). Long stops and short stops have
  separate levels.
- There are **three key holders**: Cloak, Gloam and Rooq (decided Dec 15). For every market, side, level and version,
  each holder makes its own ML-KEM-768 key pair. It publishes the public key and commits `keccak(seed)` on chain. The
  public keys are served off chain; one Merkle root per market, side and version goes on chain.
- A long's level is **released** when the mark falls to that level's top edge. A short's is released when the mark
  rises to its bottom edge. At that moment every stop in the level is within one cell of the mark.
- **Levels move with funding.** A stop is kept as its stored level (section 7: the stop price less the side's funding
  total at open) and fires when the mark less the side's funding total now reaches it. So levels, bands and their
  edges are all in stored-level terms, and "the mark reaches a level" means the mark less the side's funding total
  does. Funding then shifts every sealed stop of a side together, and each stays in the level it was sealed to. A
  top-up (section 7) reseals the new stop.

### Sealing a stop (the trader's device, at open)

- Pick a random key `k`. Encrypt `(stop, take-profit, salt)` under `k` with AES-256-GCM.
- Split `k` two-of-three (Shamir), and seal share `i` to holder `i`'s key for that side and level with ML-KEM-768.
- Post the box and the three sealed shares with the order. Nothing says which level they're sealed to: an ML-KEM
  ciphertext doesn't show which public key it was made for.
- The order carries `stopCommit = Poseidon(stop, tp, salt)` in place of the plain stop. The `open` proof checks the
  safety rules (leverage cap, loss at the stop) against the hidden stop, outputs its public band, and proves the
  commitment matches. Isolation holds exactly as before.
- The proof can't check the seal (ML-KEM inside a circuit is out of reach). A seal that doesn't open only hurts its
  own position (below).
- Take-profits are sealed the same way, to the levels on the other side of the entry.

### Release and fire

- When the mark (the read precompile) reaches a level's edge, each holder posts that level's seed. The contract
  checks it against the committed `keccak(seed)`, and that the mark has reached the level.
- Once two of the three seeds are out, **anyone** can open `k` for every stop sealed to that level. They find them by
  trying every sealed stop of that market and side whose band covers the level. With the wrong key ML-KEM returns a
  random key and the AES-GCM tag fails, so it takes milliseconds for hundreds of positions.
- **Firing is a reveal.** Anyone posts `(stop, tp, salt)`; the contract recomputes the commitment and checks the mark
  is past the stop. That's one hash per position, no proof. Many fires go in one transaction and net into the next
  batch. Keepers have no special role: bots and the trader can fire too.
- A released level's keys are spent. Every position opened after that seals to the level's next version, whose public
  keys are published ahead of time.

### What anyone can see, and when

- **Before the market reaches a level:** only the band. No one holder can open anything. Two holders working together
  could open every stop, as two signers of a two-of-three multisig can move its money. Three-of-three is the stronger
  setting; it leans harder on the band's edge for liveness.
- **After a level is released:** that level's stops are public, as the market is right there. If the price touches
  the level and turns back, the stops in it that didn't fire stay readable: one cell of stops, near the mark, after
  the market went there.

### The band, and its edge

- The `open` proof also outputs a band: a public price range the stop lies in, about 1–2% wide for BTC and ETH, wider
  for HYPE (capped at 5x). Example: stop $91,000, band $90,000–$92,000. The public sees "a stop somewhere in
  $90k–$92k", which isn't enough to hunt a level.
- The contract caps total size per band (the backup fund rule already counts stops in bands), so a stack of stops
  firing at once can't gap Hyperliquid past what the backup fund can cover.
- **While the price is inside the band**, a stop fires at its exact price once its level is released.
- **Once the price is past the band's far edge** (below $90,000 for that long), the stop has certainly been crossed,
  so **anyone** can fire the position at the market price. No secret is needed: the band is public. This is the
  safety net for the day the key holders fail to release.
- Whoever fires past the edge gets a small reward from the position, as liquidation bots are paid on lending apps, so
  bots watch.

| | The stop fires at |
| --- | --- |
| Two holders release (normal) | the exact stop, $91,000 |
| Fewer than two release, with the edge rule | about $90,000, a bit late |
| Fewer than two release, no edge rule | nothing fires: $88k, $85k, $80k… |

### A seal that doesn't open

A trader who seals garbage, or seals to the wrong level, hides their stop even from its release. It then fires at the
band's far edge, from that position's own deposit: the open rule keeps the deposit able to pay down to the band edge
plus G. Nobody else carries it, so there's nothing to gain by it.

### Who pays for a late stop

The trader, from that position's deposit, as with a public stop (section 5): a hidden stop fires at its price, or at
the mark if the market is already past it. If the release doesn't come and the price crosses the band's far edge,
anyone may fire the position there; the fund only pays past the band edge plus G. That's why the fund rule counts
stops by band (section 6): the band edge bounds how late a missed stop can be fired.

### Speed

- A release is one transaction per holder: a 32-byte seed and one hash check. The holders watch the precompile's mark
  and post the moment a level is reached, so a stop fires a block or two after the mark reaches its level.
- Stops don't wait for a batch: a fire closes its positions at once, and the house resends whatever Hyperliquid
  didn't fill as soon as each answer comes back.

### Unseen, our first draft, and this, compared

| | Unseen | First draft (keepers hold stops) | Sealed to price levels |
|---|---|---|---|
| Who can read a stop before the price reaches it | Its relayer, always, alone | Every keeper | Nobody alone; two of the three holders together |
| Can the operator trade ahead of the stops | Yes | Yes | No: when a level opens, everyone sees it at once |
| Can the operator fire at a level the trader didn't set | Nothing on chain prevents it | No: the commitment | No: the commitment |
| Who can fire | The relayer only | Keepers in the band, anyone past its far edge | Anyone once the level opens; anyone past the far edge |
| If the operators are all down | Stops don't fire (no backstop described) | Fire at the band's far edge | Fire at the band's far edge |
| What the public sees | Nothing | The band | The band, and one level's stops once the market reaches it |
| Post-quantum | Not claimed | Depends on how the keepers' copies are sealed | Yes: ML-KEM-768, Keccak, Shamir |

Unseen's stops are hidden from the public only, and rest on one company's server. The sealed design hides them from
us as well, and keeps the two guarantees Unseen doesn't have: a commitment no operator can fire around, and a backstop
that works with every operator down.

### What we can then claim

Nobody, us included, can read where a stop is until the market gets there. Nobody public sees who traded, how much
they put in or how leveraged they are, and one trader's loss never reaches another's, even if every operator goes
down. What stays visible: each stop's band, the stops of a level once the market has reached it, and (until section
13's step 5) each order's size and direction. Two key holders together could read every stop, and we say so.

### Costs

- On chain per position: three ML-KEM-768 ciphertexts (1,088 bytes each) and the AES box, about 3.4 KB. Cloak's
  post-quantum memos measure about 205k gas for 4.5 KB, so roughly 150k to 200k gas more per open. Unmeasured for us.
- Off chain: public keys for every level. BTC at $150 levels, 30% either side of the price, is about 360 levels a side:
  about 430 KB of public keys per holder, side and version.
- Each holder (Cloak, Gloam, Rooq) runs its keys and a release service on its own servers, so no one outage or
  breach reaches two of them.
- A slightly bigger `open` proof (the commitment and the band). No ML-KEM inside any circuit.

## 13. CloakxRooq perps against Unseen (Dec 15)

Cloaked Perps is being built with Rooq: Cloak's engine (Hyperliquid's book through ElysiumCoreWriter) with Rooq's
privacy design. This section is that product against Unseen (unseen.money), its closest rival: where Unseen stands,
what it does better, and the order of work.

**Decided (Dec 15):**
- **The stop key holders are Cloak, Gloam and Rooq**, two of three to release a level (section 12).
- **Wait for Elysium's precompiles.** Launch on ElysiumCore when they ship (PRECOMPILES.md). No HyperEVM pool, and no
  KeeperCore launch.
- **No new markets or products for now:** no stock markets, outcome markets or public API.
- **Accounts move to post-quantum once Project Afterlight phase 3 is live.**
- **Hidden stops that not even the keepers can read** (section 12).

### Unseen, as read on Dec 14

From its docs (unseen.money/docs: contracts, privacy, trading, hidden margin, token, API) and its contracts on Elysium
mainnet. docs.unseen.money doesn't resolve, and no source repository or audit is listed.

- **Product.** BTC, ETH, SOL and HYPE perps at up to 10x (5x HYPE). Ten HIP-3 stock and index perps listed by trade.xyz
  (up to 10x, $25,000 per market per account). Outcome markets with Resolve. A REST API with EIP-712 orders. A token.
- **Execution.** One contract on HyperEVM owns a shared Hyperliquid account (a crypto pool and a stock pool). Each
  trader is an **alias**, an account in the pool's ledger, its key derived from a wallet signature. Orders net every
  second; opposite orders cross inside the pool at the middle of Hyperliquid's book; the rest goes out as one
  immediate-or-cancel order. Money reaches the pool from the Elysium vault through Relay, by one-time addresses.
- **Privacy.** The vault hides who funded an alias. The alias's "positions, orders, liquidation prices and P&L" are
  public, and every trade a trader makes sits on the same alias. Stops, take-profits and limits are held by the
  relayer, so they are hidden from the public but rest on the relayer alone. "Hidden margin": a server adds margin
  when an alias nears liquidation, so its real liquidation price is hidden; the server knows the amount.
- **Proofs.** Not named in the docs. Their verifier on Elysium (`0x30eE57beF5960785d012fAa9cd2176073b557a7c`) exposes
  `verify(bytes,bytes32[])`, the interface Barretenberg generates for Noir's UltraHonk, and calls the BN254 curve
  precompiles: pairing-based, **not post-quantum**. (Read from the bytecode, not from source.)
- **Trust.** Vault, bridge, fee collector and both pools are upgradeable proxies behind a 6-hour timelock; the docs
  don't say who holds the upgrade role. The relayers run on Railway.

### What Unseen does better today

| | Unseen | Us | What we do about it |
|---|---|---|---|
| Live | Yes, on HyperEVM's CoreWriter | Waiting for Elysium's precompiles | Step 1, the day they ship |
| Stops hidden from the public | Yes, on its relayer | Public cells | Step 2: sealed to price levels, hidden from us too (section 12) |
| Crossed orders | Cross at the middle of Hyperliquid's book | Cross inside the pool at Hyperliquid's fill price (`_settle`) | Step 4 |
| Limit orders | Rest for up to 30 days | An order whose limit the mark has passed is cancelled at the flush | Step 4 |
| Markets, outcome markets, API | 14 markets, outcome markets, a public API | 4 crypto markets, the SDK | Not now (decided Dec 15) |

### Where we are ahead, and stay ahead

| | Unseen | Us |
|---|---|---|
| Linking a trader's positions | One alias holds every trade and its P&L history | Each position is a one-off note; nothing links two (built) |
| Deposit and leverage | Public (hidden margin hides part, and its server knows how much) | Private (built) |
| Stops | Its relayer reads them all, and nothing on chain backs them | Nobody reads them before the price arrives; a commitment and a band backstop (step 2) |
| Order size and side | Public per alias | Public per one-off order today; only each batch's net after step 5 |
| Proofs | UltraHonk on BN254: forgeable by a quantum computer | Hash-based (step 3) |
| Memos | Not named | AES-256 under the owner's secret: no key exchange a quantum computer can break (built) |
| Custody | Upgradeable proxies, admin not named | PoolCustody: money out only to the pool, agents behind a delay (built); verifiers immutable (step 7) |

### Stops and liquidation, against the golden rule

The rule: **nobody's position or loss eats into anyone else's money.** Unseen, from its trading docs, its
hidden-margin docs and its post on stops (blog.unseen.money/stops), read Dec 15:

- **Stops, take-profits and limits** wait on Unseen's relayer, not on chain and not on Hyperliquid. A keeper checks
  Hyperliquid's mark every second; a triggered stop fills as a taker in the pool's next batch, within 2% of the trigger
  (5% for a stop that closes a position). "If the market jumps past that, it waits until the price is back within
  it": a stop can stay open through a gap. Stops are optional. Nothing says what happens to waiting stops while the
  relayer is down.
- **Liquidation:** "An account is liquidated when its value falls below the maintenance margin of its positions"; the
  pool closes positions with a 1% penalty. Who runs it and how often isn't stated. Cross margin per alias, up to 10x.
  Hidden margin tops an account up to 2x maintenance when it falls under 1.5x, but "a market that moves very fast can
  liquidate you before the margin is added".
- **A loss past an account's margin:** not addressed. Each pool has an insurance fund (half the trade fee). No socialized
  loss, auto-deleverage, or what happens when the insurance fund runs out is described. The shared Hyperliquid account
  holds every alias's margin, so a hole there is in everyone's money.

| | Unseen | Cloaked Perps |
|---|---|---|
| Is there always a stop | No, optional | Yes, mandatory on every position (section 5) |
| Gap past the stop | The stop waits until the price comes back within 5%; liquidation is the real backstop | Fires at the mark at once; the jump is paid from that position's deposit |
| What one position can lose | Its account's whole margin, across all its positions (cross margin) | Its own deposit; nothing reaches the trader's other notes or anyone else's |
| A loss past the margin | Not stated; the hole is in the shared account, where everyone's margin sits | The backup fund pays it (`claim`'s deficit), never another trader |
| Is the fund big enough | Not stated | The fund rule: every open is refused unless the fund covers a gap through its band and its neighbour's (section 6) |
| Who can trigger | Unseen's relayer and keeper only | Anyone, once two of Cloak, Gloam and Rooq release a level, and anyone past the band's far edge with no release |
| If the operator is down | Not stated | Stops still fire at the band's far edge, paid from the deposit (deposit covers band edge plus G) |
| Who sees the trigger | Unseen's relayer, always | Nobody until the market reaches its level |

On the rule, Unseen is silent where it matters: a gap past an account's margin lands in the shared account. Ours bounds
every position's loss to its own deposit, and the rest to a fund that refuses new risk it can't cover.

### What the spec doesn't settle yet

Not every hole is closed. These are the ones that touch the golden rule, post-quantum or privacy:

1. **A gap bigger than the backup fund.** The fund rule keeps it unlikely, but if a crash ever exceeds it, the hole sits
   in the pool, and the last trader to withdraw would carry it. That breaks the rule. A named backer of last resort is
   needed, capital put up by Cloak, Gloam and Rooq and never traders', with the order it pays in written down.
2. **Hyperliquid liquidating the shared account.** The float rule (20% of the pool's net position, at mark) and the
   funding ladder's top-ups keep the account above Hyperliquid's maintenance. If they failed, Hyperliquid would close
   every position at once. The simulations (SIM-POOL.md, SIM-LADDER.md) set the float; the case needs its own runbook.
3. **The pool's Hyperliquid account answers to elliptic-curve keys.** The registrar and agent keys that place its
   orders are secp256k1. A quantum computer that recovered one could trade the account (not withdraw: PoolCustody
   only pays the pool). `reconcile` would catch it and make the market close-only, after the damage. Nothing in a
   contract of ours can fix the key type; it moves with Hyperliquid and Kinetiq.
4. **Order size and side are public** until step 5, and step 5's batch prover still sees the orders.
5. **Rooq's part beyond holding a key** (circuits, review, operations) isn't written down yet.
6. **Nothing is measured:** gloam-pq gas for our circuits, the sealed stops' memo gas, the release service's latency.

### The plan, in order

**1. Elysium's precompiles.** Follow PRECOMPILES.md the day testnet's ArbOS version changes: real signatures into
`IElysium.sol`, `MockElysium` to match, bind PoolCustody's account, deploy with `coreKind: "elysium"`, then the custody
trial and a small round trip. *Done when:* a tester deposits, opens, fires a stop, closes, claims and withdraws on
Elysium testnet, with fills from Hyperliquid testnet through ElysiumCoreWriter and `reconcile` reading the real
position.

**2. Hidden stops, sealed to price levels (section 12).** The commitment and band in `open`, the three holders' level
keys and their release, reveal-to-fire by anyone, the band-edge backstop and its reward, an immediate resend on fires.
*Done when:* before the market reaches a level, no single holder (us included) can read a stop in it; a stop fires at
its exact price once two holders release, and past the band's far edge when they don't.

**3. Post-quantum proofs, on Gloam's prover.** Gloam's hash-based system (gloam-pq v1, MIT: Spartan plus a
Ligero-style hiding commitment, Keccak only, no trusted setup, about 100 bits proven in the unique-decoding regime)
reads Circom R1CS and keeps Poseidon over BN254's field. Our circuits are Circom with that Poseidon, so they move
without a rewrite: same circuits, same public inputs, new prover and verifier.
- Build each circuit's blob for the gloam-pq prover; generate the Solidity verifiers from Gloam's
  `contracts/src/verifiers/pq/`; run the prover in the browser as wasm.
- **Budget.** Gloam's transfer circuit (6,270 constraints) gives a 152 KB proof and 8.5M gas to verify. Elysium takes
  95 KB per transaction, so a proof is written on chain in parts first (`GloamProofStage`, about 16M gas), then sent.
  Every action with a proof (open, close request, claim, spend) has to fit under Elysium's 32M gas a transaction
  (Gloam's relay sends at most 25M), so circuits stay small. Not yet measured for ours.
- **Never wrap the proof in Groth16 for cheaper gas.** That brings the pairing back.
- The development Groth16 keys and the trusted-setup ceremony (PROTOCOL.md, "Not in v0") drop out of the plan.

*Done when:* `npm test` runs end to end on gloam-pq proofs, and each action's gas is measured on an Elysium fork.

**4. Better fills, same markets.**
- **Cross at the middle of the book.** The crossed part of a batch settles at Hyperliquid's mid from the read
  precompile; only the net part takes Hyperliquid's fill price.
- **Resting limit orders.** An order whose limit hasn't been reached waits in its market instead of being cancelled at
  the flush, and joins a batch when the mark reaches it.

**5. Hidden order size and side.** Today each order's size and side are public, though no one can link two orders.
The aim is that the public sees only each batch's net order and its fill.
- The open proof outputs `orderCommit = Poseidon(side, lots, limit, salt)` in place of the plain order.
- The batch is proven: the committed orders net to the order sent to Hyperliquid. With up to 96 orders a batch, that's
  about 96 Poseidon openings, a few tens of thousands of constraints: measure it against step 3's budget first.
- Who builds that proof is the open question. It needs the orders in the clear, so whoever proves a batch sees its
  orders. Section 12's approach doesn't carry over, since a batch can't wait for a price.
- `claim` works out gain or loss inside the proof from the private size and the public fill, close and funding
  figures.
- **Also open:** the backup fund rule and the per-band caps count sizes; with hidden sizes they need committed totals
  per band, updated by proof (as Rooq folds hidden open-interest changes). A batch with one order still shows that
  order on Hyperliquid. Partial fills hand out whole orders in turn, and that allocation has to be proven too.

**6. Post-quantum accounts, once Project Afterlight phase 3 is live.** Today the secret is `keccak(signature)` from
the wallet (`app/src/account.ts`). A wallet's public key is on chain from its first deposit, so a quantum computer
that recovers its private key could sign again, read every memo and spend every note.
- New accounts start from a passkey's PRF output or a random 32-byte seed the trader backs up. Never from a
  signature.
- A one-step move for existing accounts: spend each note into the new owner.
- Memos stay AES-256-GCM under a key derived from the secret: already post-quantum.

**7. Before mainnet.** Verifiers are immutable: no proxy and no `setVerifier` on any path money takes. Admin powers
are named, timelocked and listed. Every contract is source-verified. An outside audit of circuits and contracts.

### What we can then say, plainly

No one public sees who trades, how much they put in, their leverage or which positions belong together, and nobody,
us included, can read a stop before the market reaches it. After step 5, the public sees only each batch's net order.
The proofs that move money and the sealed data on chain hold against a quantum computer. Wallets, Hyperliquid's
accounts and the chains themselves still sign with elliptic curves, which no contract of ours can change.
