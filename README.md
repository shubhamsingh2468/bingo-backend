# GOOD BINGO backend

Node.js, Express, MongoDB/Mongoose, and Socket.IO backend for the Expo client.

## Requirements

- Node.js 20+
- MongoDB running as a replica set (MongoDB transactions are used for wallet debits, card locks, and payouts).

For a local MongoDB installation, start it with `mongod --replSet rs0`, then run once in `mongosh`:

```js
rs.initiate()
```

MongoDB Atlas replica-set connections work as well.

## Start

```powershell
cd backend
Copy-Item .env.example .env
# Set JWT_SECRET and SUPER_ADMIN_ACCESS_KEY to different long random values; set MONGODB_URI if needed.
npm install
npm run dev
```

The API and Socket.IO server listen on port 4000 by default. `GET /health` checks readiness. Demo sign-in is local-development only and is disabled in production; replace it with verified Telegram Web App init-data authentication before deployment. Do not use the demo wallet for real-money transactions.

The super-admin sign-in screen uses `SUPER_ADMIN_ACCESS_KEY`, which must remain in the backend `.env` and must never be added to an `EXPO_PUBLIC_` variable. For local development only, `ADMIN_ACCESS_KEY` is accepted as a migration fallback so existing Expo Go setups continue to work; set `SUPER_ADMIN_ACCESS_KEY` before production, where the legacy key is rejected. The panel can update room stakes, suspend player accounts, review payment requests, update fairness-monitor thresholds, and close persisted game-integrity alerts. Those actions are recorded in `AdminAuditLog`.

Deposits are manual-verification requests: a player submits an external payment reference, and an approved request credits their wallet. A withdrawal request reserves the player's wallet balance; rejecting it refunds that balance. MongoDB replica-set transactions are required for these wallet operations. A real payment gateway, bot-player engine, IP/collusion telemetry, campaign service, and administrator identity lifecycle are not included. Payment-provider connectivity is reported as `NOT_INTEGRATED`.

## Features

- JWT-authenticated API and Socket.IO channels.
- Transactional wallet stake deductions, retry idempotency, and atomic per-round card reservations.
- Server-generated deterministic boards for cards 1-600, up to three cards per entry, B/I/N/G/O calls, countdowns, marks, false-BINGO disqualification, and equal split payouts.
- Daily, weekly, and last-week leaderboard endpoints.
- Super-admin-only dashboard, room, player, payment-review, fairness settings, alert, and audit endpoints under `/api/admin`.
- User deposit and withdrawal request endpoints; review and wallet changes are audited and transactional.
- Live admin room updates over Socket.IO with HTTP polling fallback.

Player payment requests use `POST /api/payments/deposits` with `amount`, `providerReference`, and an `Idempotency-Key` header. `POST /api/payments/withdrawals` uses `amount`, `payoutDestination`, and the same idempotency header. Withdrawal approval requires the operator to provide a settlement reference after the manual transfer. Players can inspect request status with `GET /api/payments/mine`.

Run focused game-rule tests with `npm test`.
