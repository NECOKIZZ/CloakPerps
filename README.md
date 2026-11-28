# Cloaked Perps

Private perps on Hyperliquid's order book, from private balances on Elysium. A position is a private note, not a row
in a public ledger: nobody sees who holds it, and nothing links one position to another or to a wallet.

> **Early design work.** Nothing here is deployed, and nothing is audited. The spec's numbers are placeholders until
> the simulation sets them.

## How it works, in short

- **Money** stays in Gloam's vault on Elysium as private USDC notes, proven with Gloam's own circuit. Opening a
  position spends one; closing it makes a new one.
- **Positions** are notes in Cloaked Perps' own tree, proven with its own circuit: market, side, size, entry, stop,
  deposit and funding, readable only by their holder.
- **Trades** go to Hyperliquid's real book through one shared account, via Kinetiq's ElysiumCoreWriter. Hyperliquid's
  own traders take the other side; Cloaked Perps never bets against anyone.
- **Nobody's loss reaches anybody else.** Every position has a mandatory stop and a safety deposit sized for a sudden
  gap past it, a backup fund covers what's left, and losses are never charged to other traders.
- **No one bridges.** The pool keeps a USDC float on Hyperliquid, topped up in bulk; margin stays on Elysium.

The full design, with its open problems, is in [docs/SPEC.md](docs/SPEC.md).

## Repo

```
docs/SPEC.md        the design
docs/SIM-GAPS.md    what price history says about gaps past a stop (generated)
src/model/          the rules as plain code: the reference the circuits will be checked against
sim/                simulations on real price history
test/               tests of the model
```

## Run

```bash
npm install
```

```bash
npm test
```

```bash
npm run sim:gaps
```

The simulation downloads Binance's public candle archive into `data/` (git-ignored) on its first run.

MIT licensed.
