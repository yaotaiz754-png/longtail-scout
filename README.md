# LongTail Scout 🦎

**An autonomous due-diligence agent for the long tail of Solana markets.**

LongTail Scout screens the part of the market nobody has time to read — long-tail coins, trending Solana pools and brand-new pools — and turns any token into a grounded due-diligence report in seconds: price history, liquidity depth, holder concentration, mint/freeze authority, a transparent 0–100 safety score, a "why did it move?" explanation, and a source-cited memo you can copy or download. Every number in the UI traces back to the API call behind it (flip on **Show the API** to see the endpoint powering each panel).

Built for the **Long Tail: AI Agents with CoinGecko Data** hackathon (AI Agents track), 1–15 Dec 2026.

![Home screener](screenshots/01-home-screener.png)
![Solana trending pools](screenshots/02-trending-pools.png)
![Due-diligence report](screenshots/03-due-diligence-report.png)

## What the agent does on its own

- **Scans every 60 seconds**: Solana trending pools, new pools, and long-tail coins (CoinGecko market-cap ranks ~101–250).
- **Flags what matters**: 24h movers beyond ±20%, new pools with under $10K liquidity, watchlist tokens moving ±10% between scans.
- **Writes grounded reports**: pick any token — or paste any Solana mint address — and the agent gathers price history, pool liquidity, holder concentration, mint/freeze authority and category comparables, scores risk with a published model, and drafts a memo where every figure cites its source.
- **Explains moves**: category-relative performance, volume vs 7-day average, pool trade activity and trending status, each with a source tag.
- **Watches your wallet (read-only)**: connect Phantom to see SOL/SPL balances and run due diligence on any holding in one click. The app never requests signatures or sends transactions.

## Quick start (30 seconds, no key required)

```bash
git clone https://github.com/yaotaiz754-png/longtail-scout.git
cd longtail-scout
python3 -m http.server 8000
# open http://localhost:8000
```

That's it. The app is a dependency-free static site (HTML/CSS/vanilla JS) and runs on CoinGecko's public API with no key. Any static host works too (GitHub Pages, Netlify, Vercel).

### Optional: add a CoinGecko API key (higher limits, Pro onchain endpoints)

1. Get a free Demo key at https://www.coingecko.com/en/api/pricing — or claim the hackathon's complimentary Analyst access from the Superteam Earn listing (before 12 Dec 2026).
2. Copy `config.example.js` to `config.js` and paste your key into `COINGECKO_API_KEY`.
3. Reload. The header badge switches to "Live data · API key" and onchain calls move to `pro-api.coingecko.com`.

`config.js` is git-ignored. **Never commit a real key.** `.env.example` documents the same variables for teams that prefer a config server.

### Demo mode

Append `?demo` to the URL to run entirely on the bundled sample snapshot (`fallback-data.js`, captured 2026-12-06). The app also falls back to this snapshot automatically — clearly labelled in the UI — if the live API is unreachable or rate-limited, and keeps retrying on each scan cycle.

Deep links: `#mint=<solana-address>` opens a shareable report; `?tab=trending|new|coins` opens a screener tab.

## How CoinGecko API is used

CoinGecko data is the product's core; nothing on screen is invented.

| Panel / feature | CoinGecko endpoint(s) |
|---|---|
| Long-tail coin screener | `GET /coins/markets` (pages 3–5, sparkline + 24h/7d change) |
| Trending / new Solana pools | Onchain `GET /onchain/networks/solana/trending_pools` and `new_pools` with `include=base_token,quote_token,dex` |
| Token identity & metadata | Onchain `GET /onchain/networks/solana/tokens/{address}` and `/info` |
| Liquidity & pool activity | Onchain `GET /onchain/networks/solana/tokens/{address}/pools` |
| Price chart (listed coins) | `GET /coins/{id}/market_chart?days=7` |
| Price chart (unlisted long-tail tokens) | Onchain `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=168` |
| Coin detail, FDV, categories | `GET /coins/{id}`, `GET /coins/categories` |
| "Why did it move?" | Category 24h move + market-chart volume series + pool transactions, combined with source tags |

Without an API key, onchain token endpoints are served from CoinGecko's public onchain dataset mirror (GeckoTerminal API, the same underlying CoinGecko onchain data); with a key configured, all onchain calls switch to the Pro API host automatically. Responses are cached (45s TTL) and scans are spaced to respect public rate limits.

**Attribution:** "Data by CoinGecko API" is shown in the footer, source tags appear next to derived figures, and exported memos carry the attribution line, per CoinGecko's attribution guide.

## How Solana is used

- **Onchain market data**: all pool, token and OHLCV data is Solana (`network=solana`) DEX data from CoinGecko's onchain endpoints.
- **Mint safety checks via Solana JSON-RPC**: `getAccountInfo` (parsed mint) reveals whether **mint authority** and **freeze authority** are still active; `getTokenLargestAccounts` measures **holder concentration** (top-10 share of supply). These feed two of the six safety-score factors.
- **Wallet connection**: Phantom connect (read-only) with `getBalance` and `getTokenAccountsByOwner` to list holdings and run one-click due diligence on them. No signing, no transactions, no custody.

## The safety score (transparent model)

0–100, higher = safer. Weighted factors, all shown in the report:

| Factor | Weight | Signal |
|---|---|---|
| Liquidity depth | 25% | Total USD reserve across the token's pools |
| Holder concentration | 20% | Top-10 accounts' share of supply (RPC) |
| Authority safety | 20% | Mint/freeze authority revoked or active (RPC) |
| Volume authenticity | 15% | 24h volume vs liquidity (wash-trading smell test) |
| Track record | 10% | Oldest pool age / market-cap rank |
| Valuation stretch | 10% | FDV ÷ market cap (unlock dilution risk) |

The screener's quick badge uses a lightweight heuristic; the report runs the full model. The score is a research aid, not financial advice — the memo says so, and every input links to its source so a human can disagree with the model.

## Project structure

```
index.html            UI shell
styles.css            dark theme, responsive
app.js                data layer, agent loop, screener, DD engine, wallet
fallback-data.js      bundled sample snapshot (demo/offline mode)
config.example.js     copy to config.js to add your API key
screenshots/          README screenshots
.env.example          documented variables (no real keys)
```

**Live demo:** https://yaotaiz754-png.github.io/longtail-scout/
**Demo video:** see the Superteam Earn submission (≤3 min, linked there).

## Built during the hackathon

LongTail Scout was built from scratch during the Long Tail hackathon window (Dec 2026) for the AI Agents track: the autonomous scan loop, the six-factor safety model, the grounded memo generator, the "why did it move?" explainer and the read-only wallet view are all new work for this entry.

## Limitations & honest notes

- Public (keyless) CoinGecko access is rate-limited; heavy use benefits from a free Demo key.
- Holder concentration counts pool/exchange wallets, which inflates top-10 share for established tokens — the report notes this.
- The safety score is a heuristic model, not an audit. It is designed to surface red flags fast, not to certify any token as safe.

## License

MIT. Data by CoinGecko API. Not financial advice.
