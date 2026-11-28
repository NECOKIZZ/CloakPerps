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
| `open` | A margin note in the tree is spent (nullifier); `deposit` of it is locked in a position note, the open fee paid, the rest kept as a change note; the order obeys the open rules (leverage cap, loss at the stop, gap G) at the market's parameters, taking the entry at the order's limit | root, nullifier, change note, position note, the order, the open fee, the market's parameters |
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

## Testnet: paper Hyperliquid

Until ElysiumCoreWriter ships, the pool's Hyperliquid is `MockHyperCore`, and the keeper feeds it Hyperliquid's real
mark prices and hourly funding from Hyperliquid's public API. Testers trade against real BTC, ETH, SOL and HYPE
prices with test USDC (anyone may mint it), and nothing touches the real Hyperliquid.

- `npm run deploy` deploys Poseidon (from its fixed bytecode), the verifiers, the mock, test USDC and the pool, lists
  the four markets of `src/deploy/markets.ts`, and writes `deployments/elysium-testnet.json`.
- `npm run keeper` runs the keeper (`src/keeper/keeper.ts`): every few seconds it feeds the mock, fires every cell the
  price has reached, and flushes every market with orders waiting. Firing and flushing are open to anyone; only
  feeding needs the mock's feeder key.
- `npm run demo` is a smoke test: deposit, open a small BTC long, close, claim, withdraw.

The pool is 17 kB, under the 24 kB limit, and Poseidon deploys from `poseidon-solidity`'s fixed bytecode.

## Not in v0

- The fund rule read off the stop book (spec, section 6): v0 caps open size per market and per position instead.
- The float between Elysium and Hyperliquid (spec, section 9): in v0 every dollar stays in the pool contract, and the
  mock keeps Hyperliquid's side.
- Partial fills: a batch fills whole or fails.
- Margin from Gloam's vault: v0 takes USDC deposits directly.
- Production proving keys: `npm run setup` makes development keys from local randomness. Mainnet needs a public phase
  1 and a multi-party phase 2.
