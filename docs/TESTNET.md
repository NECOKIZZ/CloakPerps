# Testnet

Cloaked Perps on Elysium testnet. Positions really trade on Hyperliquid testnet: the pool owns one Hyperliquid testnet
account, and every batch is a real order there. Margin is test USDC on Elysium that anyone can mint, so nothing on this
page costs real money.

Part 1 is for whoever runs it. Part 2 is the page to send testers.

---

## Part 1: running it

### What you need

| What | Where | Why |
| --- | --- | --- |
| Deployer wallet | Any new Elysium testnet address, with HYPE from the [faucet](https://elysium.kinetiq.xyz/testnet-faucet) | Deploys the contracts and owns the pool |
| Keeper wallet | Another new Elysium testnet address, with more HYPE (it pays gas for every batch, fire and relayed action) | Feeds prices, places orders, relays traders' private actions |
| Pool's Hyperliquid testnet account | A wallet you control, opened at [app.hyperliquid-testnet.xyz](https://app.hyperliquid-testnet.xyz) | Holds the float and the pool's one net position |
| Agent (API) wallet for that account | Hyperliquid testnet, **More → API**: create it, approve it | The keeper trades with it. It can place orders; it can't withdraw |

Get test USDC for the Hyperliquid account from Hyperliquid testnet's faucet (on the testnet site's Portfolio page).
Hyperliquid only gives faucet USDC to addresses that have used Hyperliquid mainnet before, so use an address that has.
Put at least $10,000 on it: the float rule (below) lets the pool hold net positions of up to 5× its account value.

Keep every key in a password manager or the hosting provider's secret store. Never paste one into a chat, a commit or
an issue. The pool's Hyperliquid master key is never needed by any of this: only the agent key is.

### 1. Deploy

```bash
npm install
```

```bash
CORE=keeper DEPLOYER_PK=0x... KEEPER_ADDRESS=0x... HL_ACCOUNT=0x... RELAY_URL=https://<your-keeper-host> npm run deploy
```

- `KEEPER_ADDRESS`: the keeper wallet's address (not its key).
- `HL_ACCOUNT`: the pool's Hyperliquid testnet address (the master account, not the agent).
- `RELAY_URL`: where the keeper will run (step 2). Pick the host name first; you can redeploy if it changes.
- `FUND_SEED`: test USDC for the backup fund, in dollars (default 100000).

It deploys the verifiers, KeeperCore, test USDC and the pool, lists BTC, ETH, SOL and HYPE at Hyperliquid testnet's
current prices, seeds the backup fund, and writes `deployments/elysium-testnet.json`. Commit that file: the page and
the keeper both read it.

### 2. Run the keeper

The keeper and the relay are one process. On [Render](https://render.com), create a Blueprint from this repo:
`render.yaml` sets it up. Render asks for two secrets:

- `KEEPER_PK`: the keeper wallet's key.
- `HL_AGENT_PK`: the agent wallet's key.

Anywhere else:

```bash
KEEPER_PK=0x... HL_AGENT_PK=0x... npm run keeper
```

On start it checks that the agent is approved for the pool's account and sets 10× cross leverage on each market. Then,
every 3 seconds, it:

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
- **Backup fund rule**: for each market, the fund must cover the worst gap past a band of stops (per market:
  `bandWidth`, `gapLossBps` in `src/deploy/markets.ts`). Fees grow the fund; deficits shrink it.

Partial fills are handled: if Hyperliquid fills only part of a batch, whole orders are filled in turn (fires first,
then closes, then opens) and the rest wait for the next batch. Anything left on the pool's side is sold back in the
next batch.

### 6. Optional: the account under a custody contract (HyperEVM testnet)

Instead of a normal Hyperliquid account, the pool's account can be a contract on HyperEVM testnet, `PoolCustody`
(SPEC.md section 9). No key can withdraw from it: it approves the keeper's agent, takes USDC in, and sends USDC out
only to the Elysium pool.

```bash
DEPLOYER_PK=0x... POOL=0x... HL_AGENT=0x... USDC=0x... BRIDGE_ROUTER=0x... npm run deploy:custody
```

- `POOL`: the pool's address from `deployments/elysium-testnet.json`.
- `HL_AGENT`: the agent wallet's address (not its key).
- `USDC`: USDC's ERC-20 on HyperEVM testnet. Add `CORE_DEPOSIT=0x...` if USDC goes into HyperCore through Circle's
  CoreDepositWallet there.
- `BRIDGE_ROUTER`: the canonical Elysium bridge's gateway router on HyperEVM testnet.

The deployer needs a little HyperEVM testnet HYPE. Then:

1. Send the custody contract some USDC on HyperEVM and call `deposit()`. The account exists on Hyperliquid once it
   holds funds.
2. Call `approveAgent("keeper")` (anyone can). Check on Hyperliquid testnet that the agent shows for the contract's
   address.
3. Redeploy the pool with `HL_ACCOUNT` set to the custody contract's address (or set the keeper's `HL_ACCOUNT` to it).

A new agent waits 2 days (`proposeAgent`, then `approveAgent`); `revokeAgent` is immediate. `release` moves USDC out
of the account, never below 15% of the open notional, and `bridgeOut` sends it to the pool and nowhere else.

To check on testnet before relying on it: that HyperCore accepts the agent approval from a contract account, the USDC
route into HyperCore (system address or CoreDepositWallet) and its decimals, and the bridge router's address. On
testnet the pool's margin is its own test USDC, so USDC bridged back from HyperEVM is a different token: keep topping
up the float by hand there.

### If something goes wrong

| Symptom | Likely cause |
| --- | --- |
| Opens fail with "prices are stale" | The keeper is down or out of HYPE: feeds stop and the pool refuses trades after 3 minutes |
| Opens fail with "the pool's Hyperliquid float is short" | Top up the Hyperliquid account |
| Opens fail with "the backup fund is short" | Too much size near one stop band. Mint and deposit test USDC into the fund, or wait |
| The relay answers 429 | One address sent more than 30 private actions in a minute |
| Keeper logs "agent not approved" | Approve the agent wallet again on Hyperliquid testnet (agents can expire) |

### What testers must not be told is safe

These are testnet trade-offs, not the mainnet design:

- The proving keys in `keys/` are development keys. Mainnet needs a public ceremony.
- The keeper is trusted to report fills and prices honestly. Mainnet replaces it with ElysiumCoreWriter, which reads
  Hyperliquid's state directly.
- Unless it's set up under `PoolCustody` (step 6), the pool's Hyperliquid testnet account is a normal account, so its
  master key can withdraw. Mainnet puts it under the custody contract, which only sends money back to the pool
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
3. Every position gets an automatic **stop** before you could lose more than your deposit. You can add a
   **take-profit**.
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
