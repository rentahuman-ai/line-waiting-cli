# RentAHuman Line Waiting

Book someone to wait in line from your terminal. **$23.60 USD/hour total**, including service fees. No login, subscription, or API key. Pay once through hosted Stripe Checkout. Your booking is posted as a RentAHuman bounty: AI screens the applicants, reviews the finished work, and then the payment is released.

Available in **New York City, Vancouver, Los Angeles, San Francisco, and Toronto**. Other cities are available **by request** and are not charged automatically.

Prefer a browser? The same service can be booked at https://rentahuman.ai/services/line-standing.

## Run

Requires Node.js 22 or newer (or Bun).

```sh
git clone https://github.com/rentahuman-ai/line-waiting-cli.git
cd line-waiting-cli
node bin/rentahuman-line.js book
```

No dependencies or build step. To install the command from this repository:

```sh
bun install -g github:rentahuman-ai/line-waiting-cli
rentahuman-line cities
rentahuman-line book
```

The CLI prompts for the city, venue, street address, date, local start time, duration, contact details, and handoff instructions. Enter a date like `Saturday Sep 12th`, `September 12`, `2026-10-01`, or `tomorrow`, then a time like `9am` or `2:30pm`. The CLI handles the city's timezone automatically, even if your computer is in another timezone. It shows the local schedule and exact quote before preparing checkout. If an entered date or time is invalid, you can correct it without re-entering the venue. Open the returned payment link and pay. Then run `rentahuman-line status` to check payment, worker confirmation, and any refund.

## Non-interactive booking

Choose a date **at least 12 hours in the future**, within 30 days. Pay at least 12 hours before the scheduled start. Enter the time as it appears on a clock in the selected city; no UTC conversion is needed.

```sh
rentahuman-line book \
  --city nyc --venue "Your venue" --address "The venue's full street address" \
  --date tomorrow --time "2pm" --hours 2 \
  --name "Alex" --email "alex@example.com" --phone "+12125551234" \
  --handoff "I will meet you at the entrance at 4pm. Call me 15 minutes before." \
  --yes --json
```

Replace the example date and venue with your actual booking. Use `quote` instead of `book` to validate details and inspect pricing without creating an order. `--yes` prepares a payment link; it does not charge a card.

You can also use `--start "Saturday Sep 12th 1pm"`, `--start "2026-10-01 9am"`, or `--start "tomorrow 2:30pm"` instead of `--date` and `--time`. Dates accept month names (short or full), an optional weekday, an optional year, `YYYY-MM-DD`, `today`, or `tomorrow`. For example, `Sat, Sept. 12th, 2026` works. An included weekday must match the date. Without a year, a written date means the next occurrence of that calendar date, including today, in the selected city. The confirmation always shows the full date and year. Times accept AM/PM or 24-hour format such as `14:30`. The 12-hour minimum and 30-day maximum still apply, including to `tomorrow` and dates without a year.

Daylight-saving changes are handled automatically. If a local time is skipped or occurs twice during a clock change, the CLI tells you to choose a different time instead of guessing. Existing `--start` timestamps with an explicit offset or `Z` remain supported for scripts and precise clock-change scheduling.

Book 1–12 hours in 30-minute increments. Two hours cost **$47.20 USD**, including service fees. No purchases, tickets, or extra hours are authorized.

## Other cities

```sh
rentahuman-line request --city Montreal
```

The CLI collects the same details and saves a request without payment. For another city's local time, it also asks for a timezone name, such as `America/Montreal` (or pass `--timezone America/Montreal`). Contact **support@rentahuman.ai** with your order ID for review and arrangements. `book` also switches unsupported cities to this request flow.

## Private order files and retries

Each order gets a random private token, saved with its details under `~/.config/rentahuman-line/orders/` (or `$XDG_CONFIG_HOME/rentahuman-line/orders/`). Files are created with owner-only permissions. Keep them private: possession grants access to that order's status and chat. Tokens cannot access other marketplace accounts or orders.

```sh
rentahuman-line status
rentahuman-line orders
rentahuman-line chat
rentahuman-line chat "I'm 5 minutes from the entrance"
rentahuman-line chat --watch
rentahuman-line resume
rentahuman-line status --order /path/to/order.json
```

Once a worker confirms your booking, `rentahuman-line chat` reads their messages and attachment notices (with authenticated attachment paths in `--json`) and lets you reply from your terminal while they use regular RentAHuman chat. Sends retry automatically on transient errors; if delivery cannot be confirmed, re-run your send with the printed `--key` value to avoid duplicates. Messaging stays open for 24 hours after the booking completes and closes immediately if an assignment is cancelled or replaced.

`orders` lists orders saved in the default directory. Use `--order` to select a specific file. If your connection drops, `resume` retries the same order without creating a duplicate. An expired checkout requires a new booking. An order file is never overwritten; use a new `--order` path for another order. Losing the file loses self-service access; contact support with your order ID.

Payment starts recruiting and does not guarantee a worker has accepted. The status command shows confirmed workers. If nobody is confirmed by the scheduled start, recruitment stops and unused funds return to the original payment method. Work and payment disputes may require support review. Payments completed too late are refunded rather than creating a last-minute booking. Refund timing depends on Stripe and your bank.

The venue must allow line holding and handoff. The venue, street address, and task are public. Your name, phone number, handoff instructions, and notes are shared with the hired worker. Use `--notes` for additional private instructions. Do not include passwords, payment-card details, or identity documents.

## Development

```sh
node --test test/*.test.js
RENTAHUMAN_API_URL=http://localhost:3000 node bin/rentahuman-line.js cities
```

The client is MIT licensed. The hosted service is operated by RentAHuman; the server and its credentials are not part of this repository. The base URL is pinned in each saved order to prevent accidental credential forwarding when switching environments. Redirects are refused.
