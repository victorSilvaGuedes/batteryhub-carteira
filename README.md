# Carteira (Wallet) 🇧🇷 — BatteryHub Add-on + Cloudflare Worker

A Windows taskbar add-on for [BatteryHub (Wireless Device Battery Monitor)](https://github.com/ferloom/Wireless-Device-Battery-Monitor) that shows your checking balances, credit card bills, due dates, limit usage bars, and investments on hover — powered by a self-hosted Cloudflare Worker and [Pluggy](https://www.pluggy.ai/) (Brazilian Open Finance).

This repository contains the **full source code** of:
- `addon.json` / `wallet.py` — The Python add-on (at the repository root for direct BatteryHub installation and update notifications)
- `lang/pt-BR.txt` — Portuguese (Brazil) localization for the add-on UI strings
- `worker/` — The self-hosted Cloudflare Worker backend (TypeScript)

> **Note for users outside Brazil:** Pluggy is a Brazilian Open Finance aggregator. To use this in other regions, you can adapt `worker/src/index.ts` to another aggregator such as Plaid, SimpleFIN, GoCardless, TrueLayer, Salt Edge, or Belvo.

---

## What it does

- Adds a monochrome wallet icon to the Windows taskbar via BatteryHub (rendered with the same `4×4` subpixel stroke style as BatteryHub's built-in icons).
- Displays a native-styled hover card with:
  - Total checking balance & total upcoming credit card bills
  - A 2×2 grid of up to 4 banks/cards with balance, open bill, due date, total used, limit percentage bar, and available limit
  - Optional investments section with total invested, profit (`+R$ ...`), yield percentage, and individual assets (up to 6 rows + overflow count)
- Exposes two native toggles inside BatteryHub's add-on settings:
  - **Show investments** (`ShowInvestments`) — show/hide the investments section
  - **Show each investment** (`ShowInvestmentDetails`) — show/hide individual asset rows
- Refreshes data every **15 minutes** and caches the last response locally so the card renders instantly.

---

## What it needs

- **Windows** with [BatteryHub](https://github.com/ferloom/Wireless-Device-Battery-Monitor) installed
- **Python 3** with **Pillow**:
  ```powershell
  pip install pillow
  ```
- **Your own self-hosted Cloudflare Worker** (deploy from `worker/`):
  - `PLUGGY_CLIENT_ID` and `PLUGGY_CLIENT_SECRET` stored as Cloudflare Worker Secrets
  - `WIDGET_TOKEN` (a random long secret token you generate) stored as a Cloudflare Worker Secret
  - Your bank Pluggy `ITEM_*` IDs set in `worker/wrangler.jsonc` (kept empty in this public repo)
- A local configuration file at `%LOCALAPPDATA%\BatteryHub-Carteira\config.local.json`:
  ```json
  {
    "worker_url": "https://your-worker.your-subdomain.workers.dev",
    "widget_token": "YOUR_WIDGET_TOKEN",
    "open_url": "https://passport.pluggy.ai/insights"
  }
  ```

---

## What it connects to

This add-on handles sensitive banking data, so all connections are strictly self-hosted and minimal:

- **BatteryHub add-on (`wallet.py`)**:
  - Connects **only** to the `worker_url` you configure in `config.local.json`.
  - Makes read-only `GET /summary` and `GET /investments` requests authenticated via the `X-Widget-Token` header (never sent in the URL query string).
  - No third-party servers, telemetry, analytics, or tracking.
  - The optional action/menu item opens `open_url` (defaults to `https://passport.pluggy.ai/insights`) in your default browser.
- **Cloudflare Worker (`worker/src/index.ts`)**:
  - Connects **only** to `https://api.pluggy.ai` using your own Cloudflare Secrets (`PLUGGY_CLIENT_ID` / `PLUGGY_CLIENT_SECRET`).
  - Protects endpoints with timing-safe token validation against your `WIDGET_TOKEN`.
  - Uses no database; responses are cached in memory/edge according to `CACHE_TTL_SECONDS`.
- **Local storage (`%LOCALAPPDATA%\BatteryHub-Carteira\`)**:
  - `config.local.json` — your Worker URL and token
  - `cache.json` — last fetched summary/investments JSON for instant startup
  - `settings.ini` — toggle states from BatteryHub settings (a copy is also written to the add-on's own folder so BatteryHub always displays the current switch states)
  *(Config and cache are stored outside BatteryHub's add-on folder so updating/re-importing never wipes them.)*

---

## Setup

### 1. Deploy the Cloudflare Worker

```powershell
cd worker
npm install
```

Set your bank `ITEM_*` IDs in `worker/wrangler.jsonc`, then configure secrets and deploy:

```powershell
npx wrangler secret put PLUGGY_CLIENT_ID
npx wrangler secret put PLUGGY_CLIENT_SECRET
npx wrangler secret put WIDGET_TOKEN
npx wrangler deploy
```

### 2. Configure the BatteryHub Add-on

Create `%LOCALAPPDATA%\BatteryHub-Carteira\config.local.json` with the Worker URL returned by `wrangler deploy` and the same `WIDGET_TOKEN`.

### 3. Install into BatteryHub

1. Open BatteryHub → **Add-ons** → **Unofficial**.
2. Paste the repository URL: `https://github.com/victorSilvaGuedes/batteryhub-carteira`
3. Confirm the prompt (**Yes**). BatteryHub will automatically notify you when a new version is pushed.

---

## License

Licensed under the [MIT License](LICENSE).

---

## Security

- Never commit `config.local.json`, `.dev.vars`, `.env`, `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, `WIDGET_TOKEN`, or your personal Pluggy `ITEM_*` IDs.
- All personal identifiers in this repository have been replaced with empty strings or placeholders.
