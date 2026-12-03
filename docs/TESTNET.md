# Testnet

Cloaked Perps on Elysium testnet. Positions really trade on Hyperliquid testnet: the pool owns one Hyperliquid testnet
account, and every batch is a real order there. Margin is test USDC on Elysium that anyone can mint, so nothing on this
page costs real money.

Part 1 is for whoever runs it. Part 2 is the page to send testers.

---

## Part 1: running it

### What you need

**One testnet wallet does everything:** it deploys the contracts and owns them, runs the keeper and the relay (gas on
Elysium), and its own Hyperliquid testnet account is the pool's account until the custody contract takes over
(step 6). Its key goes in `.env` as `TESTNET_PK` (copy `.env.example`; `.env` is git-ignored) and in Render's secret
store. Never in a commit, a chat or an issue.

The wallet needs:

| What | Where | Why |
| --- | --- | --- |
| Elysium testnet HYPE | the [faucet](https://elysium.kinetiq.xyz/testnet-faucet) | Gas: deploys, and every batch, fire and relayed action |
| Hyperliquid testnet USDC, at least $10,000 | Hyperliquid testnet's faucet, on [app.hyperliquid-testnet.xyz](https://app.hyperliquid-testnet.xyz)'s Portfolio page | The float: the pool holds net positions of up to 5x its account value |
| HyperEVM testnet HYPE and a few USDC | Moved from the wallet's Hyperliquid testnet balance to HyperEVM | Only for the custody contract (step 6) |

Hyperliquid only gives faucet USDC to addresses that have used Hyperliquid mainnet before.

### 1. Deploy

```bash
npm install
```

```bash
RELAY_URL=https://<your-keeper-host> npm run deploy
```

- `RELAY_URL`: where the keeper will run (step 2). Pick the host name first; you can redeploy if it changes.
- `FUND_SEED`: test USDC for the backup fund, in dollars (default 100000).
- `HL_ACCOUNT`: the pool's Hyperliquid account. Defaults to the wallet's own; set it to the custody contract once
  step 6 is done.

It deploys the verifiers, KeeperCore, test USDC and the pool, lists BTC, ETH, SOL and HYPE at Hyperliquid testnet's
current prices, seeds the backup fund, and writes `deployments/elysium-testnet.json`. Commit that file: the page and
the keeper both read it.

### 2. Run the keeper

The keeper and the relay are one process. On [Render](https://render.com), create a Blueprint from this repo:
`render.yaml` sets it up and asks for one secret, `TESTNET_PK`. Anywhere else:

```bash
npm run keeper
```

On start it checks who signs the pool's Hyperliquid orders (the wallet itself, when the account is the wallet's own;
or the wallet as an approved agent, when the account is the custody contract) and sets 10x cross leverage on each
market. Then, every 3 seconds, it:

1. feeds KeeperCore Hyperliquid testnet's marks, funding and the account's value (one transaction every 20 seconds,
   or sooner when a price moves 0.05%);
2. fires every stop and take-profit cell the price has reached;
3. flushes each market with orders waiting into one net order;
4. places that order on Hyperliquid testnet (immediate-or-cancel, at the worst limit any order in the batch accepts)
   and reports the fill back to the pool.

`GET /health` answers once it's up. Check `https://<your-keeper-host>/health` shows the pool's address.

### 3. Host the page

On [Vercel](https://vercel.com), import the repo: `vercel.json` builds it. No settings are needed: the page reads the
relay's address from the deployment file. (`VITE_RELAY_URL` overrides it.)

### 4. Smoke test

With a third testnet wallet holding a little HYPE:

```bash
TRADER_PK=0x... npm run demo
```

It mints test USDC, deposits $1,000, opens a 0.01 BTC long with a stop and take-profit 3% away, waits for the batch,
closes, claims and withdraws. You'll see the pool's order appear on Hyperliquid testnet's explorer.

### 5. Watch it

The page's **Pool** tab shows the backup fund, the float the pool needs, and the Hyperliquid account's value, with a
link to the account on Hyperliquid's explorer. The pool refuses new opens itself when either guard fails:

- **Float rule**: the Hyperliquid account must be worth at least 20% of the pool's net position (`floatBps`, 2000).
  If testers pile into one side, top the account up from Hyperliquid's faucet. The owner can change the ratio with
  `setFloatBps`.
- **Backup fund rule**: for each market, the fund must cover the house selling a band of stops into the worst 5-second
  move on record (per market: `bandWidth`, `gapLossBps` in `src/deploy/markets.ts`). Fees grow the fund; the house's
  results move it.

Partial fills are handled: if Hyperliquid fills only part of a batch, whole orders are filled in turn (fires first,
then closes, then opens) and the rest wait for the next batch. Anything left on the pool's side is sold back in the
next batch.

### 6. The account under the custody contract (HyperEVM testnet)

The pool's account becomes a contract on HyperEVM testnet, `PoolCustody` (SPEC.md section 9). No key can withdraw
from it: it approves the wallet as its trade-only agent, takes USDC in, and sends USDC out only to the Elysium pool.

What it needs on testnet was found from the chains themselves (`npm run probe:hyperevm`, no key, writes
`deployments/hyperevm-testnet-probe.json`):

| | Testnet |
| --- | --- |
| USDC on HyperEVM | `0x2B3370eE501B4a559b57D449569354196457D8Ab` (6 decimals; Elysium's USDC `0x7D29…47b2` is bridged from it) |
| Into HyperCore | Circle's CoreDepositWallet `0x0B80659a4076E9E93C7DbE0f10675A16a3e5C206` (`deposit(amount, dex)`) |
| HyperCore's USDC | token 0, 8 spot decimals, system address `0x2000…0000` |
| The canonical bridge on HyperEVM | router `0x1aAE2caD8B0249905492087EF230FcCEa3707C45`, gateway `0x7924…0cEA`, inbox `0x1117…8Ec0` |

Then, with `TESTNET_PK` in `.env`:

```bash
npm run deploy:custody
```

```bash
npm run trial:custody
```

The deploy reads the pool and the addresses above from `deployments/`. The trial moves about 2 USDC and checks, one
step at a time, what only the live chains can answer: the deposit lands in the contract's HyperCore account, HyperCore
lists the wallet as the contract's agent, the wallet's orders for the account are accepted, a release comes back to
HyperEVM, and the bridge delivers it to the pool on Elysium. It writes `deployments/hyperevm-testnet-trial.json`.

Then redeploy the pool with `HL_ACCOUNT` set to the custody contract (step 1), and restart the keeper.

A new agent waits 2 days (`proposeAgent`, then `approveAgent`); `revokeAgent` is immediate. `release` moves USDC out
of the account, never below 15% of the open notional, and `bridgeOut` sends it to the pool and nowhere else. On
testnet the pool's margin is its own test USDC, so USDC bridged back is a different token: top up the float by hand.

### If something goes wrong

| Symptom | Likely cause |
| --- | --- |
| Opens fail with "prices are stale" | The keeper is down or the wallet is out of HYPE: feeds stop and the pool refuses trades after 3 minutes |
| Opens fail with "the pool's Hyperliquid float is short" | Top up the Hyperliquid account |
| Opens fail with "the backup fund is short" | Too much size near one stop band. Mint and deposit test USDC into the fund, or wait |
| The relay answers 429 | One address sent more than 30 private actions in a minute |
| Keeper stops with "isn't an approved agent" | The account is the custody contract and the wallet isn't its agent yet: `npm run trial:custody` approves it |

### What testers must not be told is safe

These are testnet trade-offs, not the mainnet design:

- The proving keys in `keys/` are development keys. Mainnet needs a public ceremony.
- The keeper is trusted to report fills and prices honestly. Mainnet replaces it with ElysiumCoreWriter, which reads
  Hyperliquid's state directly.
- Until step 6, the pool's Hyperliquid testnet account is the testnet wallet's own, so that key can withdraw. Mainnet puts it under the custody contract, which only sends money back to the pool
  (SPEC.md, section 9).
- The relay sees which IP sent which proof. It never sees deposits or owners.

---

## Part 2: for testers

**Cloaked Perps** lets you trade BTC, ETH, SOL and HYPE perpetuals without anyone seeing how much you put in or which
wallet owns a position. Everything here is on testnets: the money is fake and free.

### Set up (2 minutes)

1. Add Elysium testnet to your wallet (the page offers to when you connect).
2. Get a little testnet HYPE for gas from the [Elysium faucet](https://elysium.kinetiq.xyz/testnet-faucet).
3. Open the page and **Connect**.
4. Click **Go private** and sign the message. That signature makes your private key for this app; the same wallet
   always gives the same one, so your positions follow you to any device.

### Trade

1. **Deposit**: click **Get 10,000 test USDC**, then deposit some. It becomes a private note: the chain sees a deposit
   but not which notes you spend later.
2. **Pick a market**, side, size and leverage (up to 10×).
3. Every position gets an automatic **stop**, where you'd lose at most 80% of your deposit. It's a trigger, as on
   every exchange: if the market jumps past it, you close where the market is, and the jump comes out of this
   position's deposit. You never lose more than you deposited. You can add a **take-profit**, which closes at exactly
   its price.
4. **Place order**. Orders are batched with everyone else's; the pool trades the net amount on Hyperliquid testnet
   within a few seconds.
5. Positions don't expire. Funding is charged or paid hourly at Hyperliquid's rate.
6. **Close** whenever you like, or let the stop or take-profit close it. Then **Claim** to get your margin back as a
   private note, and **Withdraw** to any address.

After you deposit, your wallet doesn't send anything else: opens, closes, claims and withdrawals go through the relay,
so they don't come from your address.

### What's private and what isn't

- **Private**: how much you deposited, which wallet owns which position, your balance.
- **Public**: that an order of a given size, side, stop and take-profit was placed (prices need it), and the pool's one
  combined position on Hyperliquid.

### Please tell us

- Anything that failed: what you clicked, the message shown, and the time.
- Anything confusing.
- Whether trades felt fast enough.

### Known limits

- Testnet only. Development proving keys; don't trust this with anything real.
- Prices come from Hyperliquid testnet, which sometimes drifts from mainnet.
- If the keeper is down, trading pauses until it's back. Your notes are safe on chain.
