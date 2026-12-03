# Cloaked Perps: the protocol, as built (v0)

How [SPEC.md](SPEC.md) maps onto the circuits (`circuits/`), the pool contract (`contracts/CloakPerps.sol`) and the
client (`src/sdk/`). v0 is for testnet: development proving keys, and a mock standing in for Hyperliquid.

## What's private, and what isn't

**Private:** who holds anything, how much each margin note holds, each position's deposit (so its leverage), and which
notes and positions belong to the same person.

**Public, per position:** its order (market, side, size, limit, stop, take-profit), its fills and its outcome. Each one
is an anonymous, one-off entry: nothing ties it to a wallet, or to the same trader's other positions.

The order has to be public: the pool nets orders into one Hyperliquid order, and the book needs every stop and
take-profit to fire them. Keeping it public means a position needs no private tree of its own; only margin does.

## Notes

```
owner key       ownerPk = Poseidon(secret)
margin note     leaf    = Poseidon(1, amount, ownerPk, salt)           in the margin tree (depth 20)
its nullifier           = Poseidon(salt, secret)
position note   commit  = Poseidon(2, market, side, lots, limit, stop, tp, deposit, ownerPk, salt)
```

Poseidon is circomlib's, the same in the circuits, on chain (`poseidon-solidity`) and in the client (`poseidon-lite`).
A trader's one secret opens all their notes.

## Units

USD in usd6 (1e-6 USD), prices in usd6 per coin, sizes in lots, `K` lots per coin per market. A notional in usd6 is
`lots × px / K`.

## The four proofs

| Circuit | Proves | Public inputs |
|---|---|---|
| `open` | A margin note in the tree is spent (nullifier); `deposit` of it is locked in a position note, the open fee paid, the rest kept as a change note; the order obeys the open rules (leverage cap, loss at the stop; the gap allowance G is 0 since stops close at their price) at the market's parameters, taking the entry at the order's limit | root, nullifier, change note, position note, the order, the open fee, the market's parameters |
| `own` | You hold a position note, for one action (a close at a limit) | position note, its order, the action |
| `claim` | A closed position's deposit + gain − loss becomes a new margin note; what the deposit can't cover is a public deficit | position note, its order, gain, loss, deficit, new note |
| `spend` | A margin note is spent: an amount out to a recipient, the rest as change | root, nullifier, change note, amount, recipient |

The open rules are in `circuits/lib/rules.circom`, with an integer twin in `src/sdk/rules.ts` and a floating-point twin
in `src/model/rules.ts` (the simulations).

## A position's life on chain

1. **Deposit.** USDC in; the contract hashes the margin leaf itself, so its amount is the amount paid.
2. **Open.** The `open` proof spends a margin note. The order joins its market's collecting batch.
3. **Flush.** Anyone may flush a market. Orders the mark has already passed are cancelled (their deposit and fee come
   back). The rest net into one order: only the difference goes to Hyperliquid, immediate-or-cancel, limited by the
   tightest limit on the net side (and, if the batch carries a forced close, within 5% of the mark). One batch flies at
   a time per market.
4. **Fill.** Hyperliquid's fill comes back (`onFill`, as ElysiumCoreWriter will deliver it). Every order in the batch
   gets the fill's price. A batch that doesn't fill whole fails: its orders are cancelled or reopened, its fires
   queued again.
5. **The book.** An open position joins a **cell**: its stop (shifted by its side's funding total, section 7 of the
   spec) and its take-profit, each rounded onto a cell edge toward the entry. When the mark reaches either, anyone may
   **fire** the cell: its whole size closes in the next batch, and the cell's **epoch** moves on, so positions opening
   into the same cell later aren't caught by that fire.
6. **Close.** Or the holder closes at a limit, with an `own` proof. Its size leaves its cell.
7. **Claim.** The contract works out gain or loss from the public fills and funding, less the close fee; the `claim`
   proof turns deposit + gain − loss into a new margin note. A deficit is paid by the backup fund.
8. **Spend.** Margin out, with a `spend` proof.

## Money

Every fee goes to the backup fund; every deficit comes out of it. Below zero, no market opens.

## Testnet: real orders on Hyperliquid testnet

Until ElysiumCoreWriter ships, the pool's Hyperliquid is `KeeperCore` (`contracts/core/KeeperCore.sol`), which has
the same shape: the pool calls `placeOrder`, KeeperCore emits `OrderIntent`, and the keeper places that order on
Hyperliquid testnet from the pool's account with a trade-only agent key, then calls `report` with the fill. The keeper
also feeds marks, funding and the account's value; the pool refuses trades when they're over 3 minutes old. Swapping
in ElysiumCoreWriter later replaces only KeeperCore and the keeper's venue. (`CORE=paper` deploys `MockHyperCore`
instead: Hyperliquid's prices, no real orders.)

- `npm run deploy` deploys Poseidon, the verifiers, KeeperCore, test USDC and the pool, lists the markets of
  `src/deploy/markets.ts`, seeds the backup fund and writes `deployments/elysium-testnet.json`.
- `npm run keeper` runs the keeper and the relay. Firing and flushing are open to anyone; feeding and reporting fills
  need the keeper key.
- The relay (`src/keeper/relay.ts`) sends `open`, `requestClose`, `claim` and `spend` from its own address after
  checking they'd succeed, so a trader's wallet only ever sends mint, approve and deposit.
- `npm run demo` is a smoke test: deposit, open a small BTC long, close, claim, withdraw.

Operator and tester steps are in [TESTNET.md](TESTNET.md).

## Guards

- **Float rule**: `floatBps` (20%) × the pool's net position, at mark, must be no more than the Hyperliquid account's
  value, or new opens revert `FloatShort`.
- **Backup fund rule**: each position's stop falls in a band `bandWidth` wide. When an open lands in a band,
  `gapLossBps` × (that band's size plus its larger neighbour's, on that side, at mark) must be no more than the fund,
  or the open reverts `FundShort`.
- **Partial fills**: when Hyperliquid fills part of a batch, whole orders are filled in turn (closes, then opens); the
  rest are taken back. What filled that no order took is the house's (`strayLots`), which sells it straight back.

The pool is two contracts sharing one storage (`PerpsState`): `CloakPerps` (notes, positions, claims, admin) and
`PerpsBatches` (fires, batches, fills, the house), which the pool runs by delegatecall. Every function is declared on
`CloakPerps`, so the pool has one address and one ABI.

A fired cell closes at its price (a take-profit's, or a stop's), or at the mark if the market jumped past a stop, and
the house takes its positions over and sells them on Hyperliquid on its own lane (`houseOrders`, `houseCost`; its
results go to the fund). A jump past a stop is paid from that position's deposit; only a loss past the whole deposit is
a deficit, which the fund takes in `claim`. Voluntary orders batch, up to 96 a batch, each
filled within its limit or taken back. Anything Hyperliquid fills that no order took is the house's. A batch unanswered
for 2 minutes can be expired by anyone. Who can call what, and why each is safe: [SECURITY.md](SECURITY.md).

## Not in v0

- Margin from Gloam's vault: v0 takes USDC deposits directly.
- ElysiumCoreWriter: the keeper is trusted to report fills and prices honestly until it ships.
- Production proving keys: `npm run setup` makes development keys from local randomness. Mainnet needs a public phase
  1 and a multi-party phase 2.
