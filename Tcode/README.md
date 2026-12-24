# Setup Scanner (Quotex demo-trade + multi-pair analysis)

Requires Node.js 18+ (https://nodejs.org).

    npm install
    npm start

Windows installer (optional): npm run dist

- Left: Quotex demo-trade. Log in yourself; the session persists. Press reload once after the first login.
- Right: scanner. It analyses only the chart open on the left (OTC and non-OTC currency pairs).
  Switching the chart rescans automatically. No API key needed.
- A trade is called only when the payout is 80% or more.
- If no data appears: Settings > Save feed log (goes to your Downloads folder).
- Auto-scan runs 3 seconds after each candle closes.

## Backtest (optional, uses Twelve Data, covers non-OTC pairs only)

    node backtest.js YOUR_TWELVE_DATA_KEY 64 4

Downloads past 1-min candles, replays the scanner, and shows win rate vs break-even on data
the settings were never tuned on. Add "backtest.js" to the files list only if you build an installer.







everything working but some times when score % is 80% still making loss because candle build opposite and very less amount of trade getting in day.
now, want to modify like based on support resistance, 9 ,21 ema, and candle wick rejection want to include so i will get proper confiramtion with  score to take trade, if you need anything let me know.
==> mentioned some image for reference so accordingly check the probability becase last 10-15 second of candle changing its momentum.
