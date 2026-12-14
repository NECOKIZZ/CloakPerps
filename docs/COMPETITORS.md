# Other private trading on Hyperliquid: ShieldTX and Silhouette

What they do, how it differs from Cloaked Perps, and what is worth taking. Read from their own sites and docs on
Dec 13 2026 (sources at the end); nothing here is a guess.

## The difference in one line

**ShieldTX opens one Hyperliquid wallet per trade. Cloaked Perps holds every trader's position in one shared account.**
Silhouette's shielded spot is closer to us (shared delegated wallets), but keeps its books in a TEE instead of notes,
and has no private perps yet.

## ShieldTX (by Avail)

- **Product:** private Hyperliquid perps, live, open access. 40x max leverage, every Hyperliquid perp market. "$1M+
  traded in beta." Backed by Dragonfly "+ more".
- **How:** deposit USDC into a vault on Arbitrum. Each trade is funded from a **fresh Hyperliquid wallet**; on close,
  proceeds return to the shielded balance. Trading-wallet keys are held client-side via Privy.
- **What it hides:** only the link between the funding wallet and the trades. Each trade wallet is an ordinary public
  Hyperliquid account: its size, entry and liquidation level are visible. Their own footer: *"Shielding protects
  wallet association, not market or liquidation risk."*
- **Operator sees everything:** *"Only you and ShieldTX can see your balance."* User viewing keys are "planned but not
  yet implemented".
- **Risk:** *"Your position follows Hyperliquid's rules … ShieldTX adds no rules of its own."* Liquidation is
  Hyperliquid's, per wallet; nothing is shared between traders.
- **Fees:** open 5 bps of notional + $1 (limit: the $1 refunded if unfilled); close 5 bps + ~$1 gas; close without
  shielding free; liquidation none; deposit free; withdraw $0.10; private transfer free.
- **Also:** a wallet exposure scanner (scanner.shieldtx.xyz: any public address, no wallet connection, an exposure
  score out of 100, likely copiers), an API for funds, an `llms.txt`, a trust-model page.

## Silhouette (Silhouette AG, Zug)

- **Product today:** an RFQ block-trading layer: tokenized stocks on HyperEVM, perps on HyperCore. Backers: RockawayX
  (seed lead), Amber, Protagonist, NGC Ventures, Echo, No Limits Holdings, Hivemind, HyperActive.
- **Shielded trading is spot only:** *"Shielded perpetuals are not yet available."* Orders go into a **TEE**, which
  trades through shared delegated wallets; balances live inside the TEE. *"Delegated-wallet fills are publicly
  visible, but the mapping from a given fill to an individual user's wallet is not exposed."*
- **Their perps are not private:** RFQ perps fill on *"your own Hyperliquid account"*. Fee: 1.4 bps builder fee, none
  on BTC, ETH and HYPE orders of 500,000 USDC or more.
- **Shielded fee trick:** the shared wallet has **100k HYPE staked (Platinum, 30% Hyperliquid fee discount)**;
  Silhouette passes 95% of the saving to the trader. No builder fee in shielded mode.
- **Roadmap:** shielded perps, shielded TWAP and VWAP iceberg orders, HIP-3 perps, a net settlement layer.

## Side by side

| | ShieldTX | Silhouette | Cloaked Perps |
|---|---|---|---|
| Private perps live | Yes | No (spot only) | No (testnet v0) |
| A trader's position visible on Hyperliquid | Yes: size, entry, liquidation level, on a fresh wallet | Perps: yes, on the trader's own account | No: only the pool's net position |
| Who liquidates a position | Hyperliquid, per wallet | Hyperliquid | Our mandatory stop, per note |
| Liquidation level public | Yes, per position | Yes (perps) | No; stop sizes per bucket, no owners |
| Operator sees who holds what | Yes | Inside the TEE | No: ZK notes |
| Trust | Avail's backend, Privy | TEE operator and hardware | Circuits (dev keys, unaudited), keeper, signers |
| One trader's loss reaching others | Never (separate wallets) | n/a | Only past the deposit, and the backup fund takes it |
| Margin on Hyperliquid | Full margin per wallet | Per account | Netted: opposite positions cancel in the pool |
| Leverage, markets | 40x, every perp | n/a | 10x cap, BTC, ETH, SOL, HYPE |

## Liquidation: per position against the sum

ShieldTX's one-wallet-per-trade means Hyperliquid's own engine liquidates each position on its own. Traders' risks are
separate, but every liquidation price is public, which is what liquidation hunters and copy bots read.

Our shared account means Hyperliquid sees one net position for everyone and could only ever liquidate the whole
account. No trader has a liquidation price on Hyperliquid. Per-position liquidation is ours: the mandatory stop
(SPEC section 5). The stops, the caps and the backup fund exist so the shared account never gets near Hyperliquid's
liquidation, which would hit everyone (SPEC section 2, risk 2). Netting is also an advantage: opposite positions
cancel inside the pool, so less margin sits on Hyperliquid and the float shrinks with it.

## What to take

1. **Fee discount from the shared account (from Silhouette; fits our model best).** The pool's account carries
   everyone's volume, so it climbs Hyperliquid's volume tiers faster than any one trader; stake HYPE on it too and pass
   most of the saving on. "Private, and cheaper than trading on Hyperliquid yourself." ShieldTX can't: a fresh wallet
   per trade never builds a tier.
2. **A wallet exposure scanner (from ShieldTX).** Their main acquisition tool. Ours can also show the liquidation level
   a wallet exposes, the one thing ShieldTX doesn't hide.
3. **Viewing keys.** Both pitch compliance; ShieldTX's are not built. Notes make it simple: a key that opens one
   trader's notes to an auditor and nobody else's.
4. **Spread a large position over batches (Silhouette's shielded TWAP/iceberg).** We already split size into standard
   lots; opening them across several batches instead of one stops a large position showing as a cluster.
5. **Small things from ShieldTX:** a published fee table; a cheaper close that pays straight to a public wallet
   instead of a new note; say plainly that a failed open refunds by itself; a user-facing trust page with a "who sees
   what" table (ours can say "not even us"); an `llms.txt`.

Skip: Silhouette's RFQ block trading, a different product.

Their pitch also sharpens ours: **ShieldTX hides your name. Cloaked Perps hides your position.** The public stop book
weakens that line (stop clusters, in aggregate), which moves hidden stops (SPEC section 12) up the list.

## Sources

- ShieldTX: https://www.shieldtx.xyz/, https://www.shieldtx.xyz/llms.txt, https://www.shieldtx.xyz/trust-model/
- Silhouette: https://silhouette.exchange/llms-full.txt, https://docs.silhouette.exchange/llms-full.txt,
  https://docs.silhouette.exchange/fees.md, https://docs.silhouette.exchange/faq.md,
  https://docs.silhouette.exchange/rfq/overview.md, https://docs.silhouette.exchange/rfq/hypercore/perpetuals.md,
  https://docs.silhouette.exchange/quickstart/takers.md
