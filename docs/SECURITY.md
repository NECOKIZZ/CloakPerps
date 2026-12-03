# Security review: every function, who can call it, what can go wrong

Dec 2, against the two rules in [SPEC.md](SPEC.md) section 2: the proofs must be right, and **one trader's position or
loss must never reach another trader's money.** Tests: `test/adversarial.test.ts` (attacks), `guards`, `pool`,
`keeper` and `custody`.

## The one idea

**A trader only ever gets a price they chose. Everything else is the house's.**

- **A voluntary order** (open or close) fills at its limit or better, or is taken back whole. The contract checks every
  order's own limit at the fill price, so an entry is never worse than the limit its rules were proven at.
- **A take-profit** closes at exactly its price; **a stop** at its price (shifted by funding), or at the mark if the
  market has already jumped past it. The trader can claim at once. The house takes the position over and sells it on
  Hyperliquid on its own lane. A jump past the stop is paid from that position's deposit (the open rule keeps the
  market's gap allowance G free there); only a loss past the whole deposit is a deficit, the fund's. The house's own
  slippage below the mark is the fund's. (Before Dec 3, stops closed at exactly their price and the fund took every
  gap: that let a trader farm the fund with a tight stop hedged elsewhere, so it was dropped.)
- **Whatever Hyperliquid did that no order took** is the house's, at the fill price, and the house sells it straight
  back: a partial fill, a fill for a batch that was given up on, a late answer. So the pool's Hyperliquid account
  always equals the book plus the house.
- **The house's gains and losses go to the backup fund.** The fund rule sizes the fund for the house's worst case: the
  worst 5-second move on record, across every stop in a band and its neighbour. If the fund ever goes below zero, no
  market opens until it's refilled. Nothing is taken from anyone's notes.

Before this, stops went to Hyperliquid in the same batch as voluntary orders and closed at the batch's fill. That one
shared path is where every danger found on review came from:
- a flood of orders or a tight limit could delay a stop;
- a lost answer could freeze stops;
- a gap could cost the trader more than their stop showed;
- the stop had to sit far closer than other exchanges' liquidation, to leave room for that gap.

Giving stops their own price and their own lane removes all of it at once. Stops now sit up to 80% of the deposit
(at 10x on BTC, 91% of the way to Hyperliquid's own liquidation price, up from 57%).

## How a loss could reach someone else, and why it can't

The pool shares four things:
- **The Hyperliquid account.** It equals the book plus the house, always; the house's results go to the fund.
- **The backup fund.** It takes fees and the house's results. It's sized by the fund rule, and opens stop below zero.
- **The batch queue.** It carries only voluntary orders, each filled within its own limit or taken back. A batch takes
  up to 96 orders, so every flush fits a block, and the rest go in the next. Stops never wait for it.
- **The USDC on Elysium.** It pays notes. See *liquidity* under *what stays*.

## The pool: CloakPerps (and PerpsBatches, run by delegatecall)

| Function | Who | What it can do | Why it's safe |
| --- | --- | --- | --- |
| `deposit` | anyone | USDC in, a note for any key | At least $1, so the million-note tree can't be filled with dust. |
| `spend` | a note's owner (proof) | a note out to the address the proof names | A copied proof pays the same recipient, and the nullifier stops a second spend. |
| `open` | a note's owner (proof) | a position in the queue | Rules proven at the order's limit, which settlement enforces. Fund rule, float rule and size caps are checked. Refused while the fund is below zero. |
| `requestClose` | the position's owner (proof) | its close, at a limit, in the queue | Each proof names the request's number, so a request seen on chain can't be sent again later by someone else. |
| `claim` | the position's owner (proof) | the result into a new note | Amounts come from the contract, the deficit from the proof. A replay fails, since the position is already claimed. |
| `fire` | anyone | closes a cell at its price, the house takes it | Only once the mark has reached the cell. The traders' price doesn't depend on who fires or when, so firing early, late or someone else's gains nothing. |
| `flush` | anyone | up to 96 voluntary orders to Hyperliquid | Calling it early only makes a smaller batch, which matters for privacy, not money. |
| `onFill` | the core only | an answer, taken once per order ID | A batch's settles it. The house's, or one for a batch given up on, is the house's. |
| `expireBatch` | anyone, 2 minutes after a batch went | takes the batch back | Closes reopen, and opens are cancelled and refunded. A fill that comes later is the house's. |
| `unwindHouse` | anyone | sends the house's position to Hyperliquid | Only the house's own position, at the mark ± 5%. A send unanswered for 2 minutes can be sent again; a late answer still counts. |
| `pokeFunding`, `donate`, views | anyone | | Copies the core's funding; adds to the fund; reads. |
| `listMarket` | owner | lists a market, or changes its limits | The asset, lots per coin, cell and band widths are locked once listed (they fix where open stops sit), and the fee can only go down. |
| `setCloseOnly` | owner | stops opens in a market | Can't stop closes, fires, claims or withdrawals. |
| `setFloatBps` | owner | the float rule's ratio | At least 5%. |

## Hyperliquid's side

The pool talks to Hyperliquid through one interface (`IHyperCore`) in ElysiumCoreWriter's shape:
- reads come from the precompile, sequencer-attested and checked for freshness;
- orders go out as intents, identified by a nonce (our order ID);
- answers come back by the opt-in callback, taken once per order ID.

On Elysium this becomes an adapter on Kinetiq's precompile and predeploy, with no change to the pool. On testnet it's
`KeeperCore`:

| Function | Who | Dangers |
| --- | --- | --- |
| `feed` | the keeper | Marks, funding and the account's value are the keeper's word on testnet, refused after 3 minutes. On Elysium they come from the precompile. |
| `placeOrder`, `cancelOrder` | the pool only | An order given up on is never placed afterwards. |
| `report` | the keeper | Fills are the keeper's word on testnet. Each order is reported once; an order given up on can still report a fill that happened. |
| `setKeeper`, `setMaxAge`, `setPool` (once) | owner | Testnet admin. |

The keeper is idempotent by order ID: a lost answer is read back from Hyperliquid, never placed twice. An unreachable
Hyperliquid doesn't stop it firing stops, expiring batches or unwinding the house.

## The custody contract: PoolCustody (HyperEVM)

| Function | Who | Dangers |
| --- | --- | --- |
| `approveAgent` | anyone, after the delay | Only an agent the admin proposed, after 2 days (the first at deploy). An agent can trade, never withdraw. |
| `proposeAgent`, `revokeAgent` | admin | A stolen admin key's proposal is visible for 2 days. A revoke is immediate. |
| `deposit` | anyone | Only USDC that isn't owed to the pool. |
| `release` | operator (anyone when the account is flat) | To HyperEVM, owed to the pool, never below the floor. |
| `bridgeOut` | operator (anyone a day after a release) | Only to the pool, with fees high enough to complete on Elysium. |
| `setOperator`, `proposeAdmin` / `acceptAdmin` | admin | Two steps to hand over. |

## The relay

It sends only `open`, `requestClose`, `claim` and `spend`, each simulated first, and allows 30 actions a minute per
IP. It can refuse to send (a trader can send from any wallet) and it sees IP addresses.

## What stays, and why

- **Testnet trust.** The keeper's prices and fills, and one testnet wallet as owner, keeper and relayer. On Elysium,
  the precompile and ElysiumCoreWriter replace the first, and mainnet splits the roles.
- **The fund's size limits the book.** The house can lose up to the worst 5-second move on every stop in a band, so the
  fund rule caps how many stops can sit together: about $1.8M of BTC stops per band pair with $100,000 in the fund.
  Past the worst move on record, the fund goes below zero, and opens stop until it's refilled.
- **Public stops can be hunted.** Someone moving Hyperliquid's price onto a cluster triggers it. The traders still get
  their stop price, but the house sells into the push. Hidden stops (spec section 12) remove the target.
- **Orders are visible before they reach Hyperliquid.** Someone can trade ahead of a batch or a house order. A batch
  is protected by its orders' limits; the house's sale costs the fund, never a trader.
- **Liquidity on Elysium.** Gains are paid from the pool's USDC on Elysium, while the matching profit sits in the
  Hyperliquid account until it's bridged back (custody `release`, then `bridgeOut`). If many winners withdraw first,
  later withdrawals wait for the bridge. They are late, never short.

## Tests

| What | Test |
| --- | --- |
| A stop fires where the market is; the jump is the trader's; a tight-limit order elsewhere changes nothing | `adversarial`: a stop fires where the market is |
| A crash past the whole deposit: the trader loses the deposit, the fund the rest, others withdraw in full | `adversarial`: a crash past the whole deposit |
| 100 queued orders don't delay a stop; a flush of 96 fits a block | `adversarial`: a flood of orders is just orders |
| A close replayed by someone else | `adversarial`: a close request can't be sent again by anyone |
| A lost answer; a late fill sold back by the house | `adversarial`: an unanswered batch expires; keeper mode |
| Admin powers, locked settings, unreached fires, a replayed claim | `adversarial`: who can call what |
| Partial fills (the house sells back), the float rule, the fund rule | `guards` |
| Custody: agents, the floor, the destination, bridge fees | `custody` |
