# Zerodha Trade Execution Microservice (`zeroda-execution`)

Trade execution backend for Zerodha Kite Connect API integration with SurAlgo.

## Features
- **Authentication**: Daily session generation via Kite Connect request_token exchange (`sha256(api_key + request_token + api_secret)`).
- **Order Execution**: Direct **MARKET** orders for immediate fills (as well as LIMIT, SL, SL-M support) with automated market protection (`market_protection: -1`).
- **Symbol Resolution**: Handles Angel One/NSE format (`NIFTY25AUG2624450CE`) → Zerodha Kite format (`NIFTY2682524450CE` / `NIFTY26AUG24450CE`) using smart dynamic instrument caching and algorithmic mapping for NFO & BFO (SENSEX).
- **Margin & Funds**: Real-time equity funds, cash balance, collateral, used margin, and M2M reporting.
- **Positions & Orders**: Live orderbook, positions, tradebook, order status polling with rejection diagnostics.

## Quick Start
```bash
npm install
npm run dev
```

Default Port: `5002`
