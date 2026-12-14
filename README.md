# Cloaked Perps

Private perps on Hyperliquid's order book, from private balances on Elysium. A position is a private note, not a row
in a public ledger: nobody sees who holds it, and nothing links one position to another or to a wallet.

> **v0, for testnet.** Nothing here is deployed, and nothing is audited. The proving keys are development keys, and a
> mock stands in for Hyperliquid until Kinetiq ships ElysiumCoreWriter.

## How it works, in short

- **Money** is private USDC margin notes (in v0 deposited directly; later straight from Gloam's vault). Opening a
  position spends one; closing it makes a new one.
- **Positions** are notes proven with Cloaked Perps' own circuits. Each order (market, side, size, stop, take-profit)
  is public, as the book needs it, but as an anonymous one-off entry: its owner and its deposit (so its leverage) stay
  private, and nothing links it to the same trader's other positions.
- **Trades** go to Hyperliquid's real book through one shared account, via Kinetiq's ElysiumCoreWriter. Hyperliquid's
  own traders take the other side; Cloaked Perps never bets against anyone.
- **Nobody's loss reaches anybody else.** Every position has a mandatory stop (at most 80% of the deposit lost at
  it). A stop is a trigger, as on every exchange: a jump past it is paid from that position's deposit. Only a loss past
  the whole deposit is the backup fund's, and losses are never charged to other traders.
- **No one bridges.** The pool keeps a USDC float on Hyperliquid, topped up in bulk; margin stays on Elysium.

The full design, with its open problems, is in [docs/SPEC.md](docs/SPEC.md).

## Repo

```
docs/SPEC.md          the design
docs/TESTNET.md       running the testnet, and the page for testers
docs/PRECOMPILES.md   ready for Kinetiq's precompiles: ElysiumCore, what was assumed, what to change when they ship
docs/PROTOCOL.md      how it's built: notes, proofs, a position's life on chain, what v0 leaves out
docs/SECURITY.md      every function, who can call it, what can go wrong, and the tests for each
docs/SIM-GAPS.md      what price history says about gaps past a stop (generated)
docs/SIM-POOL.md      the pool on real price history: backup fund and float (generated)
docs/COMPETITORS.md   ShieldTX and Silhouette: how they differ from us, and what to take
circuits/             the four proofs (circom): open, own, claim, spend
contracts/            the pool (CloakPerps.sol + PerpsBatches.sol on one storage, PerpsState.sol), the margin tree,
                      KeeperCore (Hyperliquid via the keeper) and a mock
contracts/custody/    PoolCustody: the pool's Hyperliquid account, held by a contract on HyperEVM (money out only to the pool)
src/sdk/              notes, the margin tree, the open rules in integers, proving
src/keeper/           the keeper (feeds, fires, batches, Hyperliquid orders) and the relay
src/model/            the rules in floating point, for the simulations
sim/                  simulations on real price history
app/                  the trading page (Vite + React): Cloak's look, Hyperliquid's layout and market data
keys/                 the circuits' proving keys and wasm, matching contracts/verifiers (development keys)
scripts/setup.ts      builds the circuits, their keys and their Solidity verifiers (skips circuits that have keys)
render.yaml           the keeper as a Render service; vercel.json hosts the page
test/                 rules, circuits, and the whole flow on Hardhat's chain with real proofs
```

## Run

```bash
npm install
```

```bash
npm run setup
```

```bash
npm test
```

Elysium testnet, trading on Hyperliquid testnet, with one testnet wallet doing everything (its key as `TESTNET_PK` in
a git-ignored `.env`, see `.env.example`). The full steps (funding, Render, Vercel, the custody contract) are in
[docs/TESTNET.md](docs/TESTNET.md). In short:

```bash
RELAY_URL=https://... npm run deploy
```

```bash
npm run keeper
```

```bash
npm run demo
```

The custody contract on HyperEVM testnet (the pool's Hyperliquid account; addresses found by the probe):

```bash
npm run probe:hyperevm
```

```bash
npm run deploy:custody
```

```bash
npm run trial:custody
```

The trading page (Cloak's look, laid out like Hyperliquid's perps page; market data straight from Hyperliquid):

```bash
npm run app
```

The whole page in a real browser, against a local chain with the contracts deployed in keeper mode, the keeper and the
relay running, and fills at Hyperliquid testnet's live prices:

```bash
npm run test:ui
```

The proving keys in `keys/` were made by `npm run setup` from local randomness: fine for testnet, never for mainnet. The
simulations (`npm run sim:gaps`, `npm run sim:pool`) download Binance's public candle archive into `data/`
(git-ignored) on their first run.

MIT licensed.
