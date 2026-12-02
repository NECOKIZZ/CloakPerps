# Security review: every function, who can call it, what can go wrong

Dec 2, against the two rules in [SPEC.md](SPEC.md) section 2: the proofs must be right, and **one trader's position or
loss must never reach another trader's money.** Each danger found is fixed and tested, or listed under *what stays* with
the reason. The tests are `test/adversarial.test.ts` (attacks), `test/guards.test.ts`, `test/pool.test.ts`,
`test/keeper.test.ts` and `test/custody.test.ts`.

## How a loss could reach someone else

Each trader's money is their own notes. The pool's only shared things are:

1. **The Hyperliquid account.** Everyone's positions are netted into it. A position that closes worse than its deposit
   covers leaves a hole in it.
2. **The backup fund.** It takes fees and records those holes.
3. **The batch queue.** Everyone's orders go to Hyperliquid together.
4. **The USDC on Elysium.** Notes are paid out of it.

So the ways in are: a stop that fills late or not at all (a hole bigger than the fund), someone acting on another's
position (closing it, firing it, replaying its proofs), the shared queue being blocked or abused, and the account
drifting from the book. Each is below.

A claim with a deficit pays its owner zero and pays nobody else. The deficit is a record of a hole that already
happened on Hyperliquid, charged to the fund. When the fund goes below zero, every market stops opening until it's
refilled. Nothing is taken from anyone's note.

## The pool: CloakPerps (and PerpsBatches, run by delegatecall)

| Function | Who | What it can do | Dangers, and what stops them |
| --- | --- | --- | --- |
| `deposit` | anyone | USDC in, a note for any key | Dust filling the million-note tree, which would stop every claim and withdrawal: **at least $1** (fixed). |
| `spend` | a note's owner (proof) | a note out to the address the proof names | A copied proof pays the same recipient, and the nullifier stops a second spend. |
| `open` | a note's owner (proof) | a position in the queue | Rules proven at the order's limit, so the entry is never worse than the limit (checked at settlement, **fixed**, see below). The fund rule, the float rule and the size caps are checked. Refused while the fund is below zero. |
| `requestClose` | the position's owner (proof) | its close, at a limit, in the queue | **Replay (fixed):** the request is public on chain, and a request that didn't go through could be sent again later by anyone, closing someone at a time they didn't choose. Each proof now names the request's number, so it works once. |
| `claim` | the position's owner (proof) | the result into a new note | Amounts come from the contract (fills and funding), the deficit from the proof. A replay fails: the position is already claimed. |
| `fire` | anyone | a cell of the book into the queue | Only when the mark has reached the cell's stop (shifted by funding) or take-profit. Nobody profits from firing someone else's stop: there's no counterparty in the pool to win it. The real-world risk is someone moving Hyperliquid's price to trigger stops (stop hunting), see *what stays*. |
| `flush` | anyone | up to 48 queued items to Hyperliquid | **Flooding (fixed):** the queue was handled in one batch with no limit, so enough spam would make a flush too big for a block and freeze every stop. Now it's a queue read from its head, at most 48 items per batch, fired cells first. **Limit griefing (fixed):** stops went out in the same order as voluntary orders, at the tightest limit among them, so a near-market order could make the batch refuse its fill and hold a stop back again and again in a crash. Now a batch carrying fired cells goes at the forced limit, and tighter voluntary orders wait for the next batch. Calling `flush` early only makes a smaller batch, which matters for privacy, not money. |
| `onFill` | the core only | settles the batch in flight | Fills are trusted from the core: on testnet that's KeeperCore, which is the keeper's word (see *what stays*). A fill for an expired batch is the house's. |
| `expireBatch` | anyone, 2 minutes after a batch went | settles it as filled 0 | **A lost answer froze its market (fixed).** Everything in it is taken back: fires retried, closes reopened, opens cancelled and refunded. If Hyperliquid did fill it, the late fill is booked to the house and sold back, never given to a trader. |
| `pokeFunding` | anyone | takes in the core's funding | Only copies the core's number. |
| `donate` | anyone | USDC into the fund | None. |
| `listMarket` | owner | lists or changes a market | **Moving stops under open positions (fixed):** a relist could change cell and band widths or lots per coin, which moves where every open stop sits. These are now locked once listed, and the fee can only go down. Caps and leverage limits can change, and they apply to new opens only. |
| `setCloseOnly` | owner | stops opens in a market | It can't stop closes, fires, claims or withdrawals. |
| `setFloatBps` | owner | the float rule's ratio (at least 5%) | Too low a ratio lets the pool take more than its Hyperliquid account can margin. An owner decision, see *what stays*. |
| views | anyone | | None. |

### Settling a batch

Room on each side goes to whole items in turn: fired cells, then closes, then opens. What doesn't fit is taken back.

**Fixed:** every voluntary order is now checked against its own limit at the fill price. Before, an order on the side
that crossed inside the pool could be filled past its own limit. For an open, that weakens the safety deposit its
rules were proven at.

**Fixed:** whatever Hyperliquid did that the book's items didn't take is the house's stray, worked out as
`account change − book change`. So the pool's Hyperliquid account always equals the book plus the stray, whatever
mix of partial fills, taken-back orders and late fills happens. Every adversarial test checks this.

**Fixed:** a stop's fill is allowed at most `min(5%, G)` past the mark. Before, it was 5% on every market. G is what
the safety deposit is sized for.

## Hyperliquid's side: KeeperCore (testnet)

| Function | Who | Dangers |
| --- | --- | --- |
| `feed` | the keeper | Marks, funding and the account's value come from the keeper's word. A false mark could fire stops; a false account value could pass the float rule. Testnet trust: mainnet reads them from the precompile instead. A feed older than 3 minutes stops every fire and open. |
| `placeOrder`, `cancelOrder` | the pool only | `cancelOrder` (on expiry) means the order is never placed afterwards. |
| `report` | the keeper | A false fill price would pay winners or losers wrongly: the same testnet trust. An expired order can be reported once, so a fill that happened is never lost from the books. |
| `setKeeper`, `setMaxAge`, `setPool` (once) | owner | Testnet admin. |

The keeper checks the chain before acting and is idempotent by order ID: if a placed order's answer is lost, the next
tick reads Hyperliquid's record instead of placing again. **Fixed:** an unreachable Hyperliquid no longer stops the
keeper's tick, so it still fires, expires and flushes.

## The custody contract: PoolCustody (HyperEVM)

| Function | Who | Dangers |
| --- | --- | --- |
| `approveAgent` | anyone, after the delay | Only an agent the admin proposed, after 2 days (the first at deploy, at once). An agent can trade, never withdraw. |
| `proposeAgent`, `revokeAgent` | admin | A stolen admin key can propose an agent, which anyone watching has 2 days to see. A revoke is immediate. |
| `deposit` | anyone | Only USDC that isn't owed to the pool. |
| `release` | operator (or anyone when the account is flat) | To HyperEVM, owed to the pool, never below the floor. Repeats in one block count against one reading. |
| `bridgeOut` | operator (anyone after a day) | **Stranded transfers (fixed):** anyone could bridge with fees too low to run by themselves on Elysium, leaving the USDC waiting for someone to redeem it by hand (Arbitrum's retryables expire after 7 days). Now at least 300,000 gas, the inbox's submission fee and enough value are required, and only the operator can call it in the first day after a release. |
| `setOperator`, `proposeAdmin` / `acceptAdmin` | admin | Two steps to hand over. |

## The relay

It sends only `open`, `requestClose`, `claim` and `spend`, and simulates each first, so it pays gas only for valid
proofs and can't be used to call an admin function. It allows 30 actions per minute per IP. It can refuse to send (a
trader can send from any wallet instead) and it sees IP addresses.

## What stays, and why

- **The keeper is trusted for prices and fills on testnet.** Mainnet replaces KeeperCore with ElysiumCoreWriter and
  the read precompile, and the spec's observation on multiple signers covers a signer outage.
- **One testnet wallet** is the pool's owner, the keeper and the relayer. If its key leaks, the attacker can feed
  prices and report fills. That's testnet only: mainnet splits these roles, with an owner Safe and no feed key.
- **A late stop still costs the fund.** If every keeper and signer is down, stops fire late, and gaps past deposits
  are holes in the Hyperliquid account. The fund rule sizes the fund for the worst 5-second move on record. Past
  that, the fund goes below zero and markets stop opening. Traders' own notes are never charged. Tested: a stop fired
  33% late costs the fund, and the other traders withdraw in full.
- **Public stops can be hunted.** Anyone moving Hyperliquid's price could trigger a cluster. Hidden stops (spec
  section 12) are the answer. Bands cap how much sits in one place meanwhile.
- **Batches are visible before they reach Hyperliquid.** Someone could trade ahead of a big net order, and a stop's
  fill can then be up to `min(5%, G)` past the mark. That's inside the deposit's gap allowance, so it stays a
  trader's own loss.
- **A take-profit fires like a stop:** in a fast market its fill can be up to the same slippage short of the target,
  never past the deposit.
- **The house's stray carries market risk** between a partial or late fill and the next batch, usually seconds. It's
  the house's, never a trader's.
- **Liquidity on Elysium.** A winner's gain is paid from the pool's USDC on Elysium, while the matching profit sits in
  the Hyperliquid account until it's bridged back (`release`, then `bridgeOut`). If many winners withdraw before
  that, later withdrawals wait for the bridge. They are late, never short. On testnet the margin token is a test
  token, so it doesn't arise.
- **The owner's float ratio and caps** are judgment calls, bounded (at least 5%, at most 10x). They belong under a
  timelock on mainnet.

## Tests

| Danger | Test |
| --- | --- |
| A close replayed by someone else | `adversarial`: a close request can't be sent again by anyone |
| A lost answer freezes a market; a late fill | `adversarial`: an unanswered batch expires, and a late fill is the house's |
| A tight limit holds a stop back | `adversarial`: an order with a tight limit can't hold back a stop |
| A late stop past the deposit | `adversarial`: a gap past the deposit costs the fund, never another trader |
| Flooding the queue | `adversarial`: a flood of orders can't push a stop back or make a flush too big for a block |
| Admin powers, locked settings, unreached fires, a replayed claim | `adversarial`: who can call what |
| A stale feed; the keeper losing and recovering an answer | `adversarial`: keeper mode |
| Partial fills, the float rule, the fund rule | `guards` |
| Custody: agents, the floor, the destination, bridge fees | `custody` |
