# PadmaTrust Bank PLC — Real-Time Bank Management System

[![Live on Render](https://img.shields.io/badge/Live_App-Render-0f3d3e?style=for-the-badge)](https://padmatrust-bank-management.onrender.com/)

**Live URL:** https://padmatrust-bank-management.onrender.com/

A full-stack, zero-external-dependency **Real-Time Bank Management System** web application built with **Node.js**, built-in **SQLite (`node:sqlite`)**, **Server-Sent Events (SSE)** for live updates, and a responsive **HTML / CSS / JavaScript** frontend.

> **Zero Demo Accounts:** The system starts with a completely clean empty database. On first launch, you create your real primary **Administrator** account directly from the browser (or CLI), and real customers register via **Open Account**.

## Key Features

### Real-Time Architecture
- **Live SSE Stream (`GET /api/events`)**: Instant push updates to connected customer and administrator browser sessions without manual page reloads.
- **Live Topbar Indicator**: Shows `Live` (green pulsing dot) while connected and automatically reconnects if dropped.
- **Real-Time Transfer Sync**: Sending funds from Account A to Account B updates both users' balances, transaction ledgers, cashflow charts, and notification badges immediately.
- **Instant Admin Governance**: Loan applications, new customer registrations, deposits, withdrawals, and term deposits appear live in the Admin Console. Suspending a user immediately disconnects and logs out their active session via SSE `force_logout`.

### Customer Portal
- **Dashboard Overview**: Total balance, active loan balance, FDR/DPS wealth summary, monthly cashflow SVG bar chart, virtual account card, quick actions, and live notifications.
- **Multi-Account Management**: Open and manage `SAVINGS`, `CURRENT`, and `SALARY` accounts with automatic unique 12-digit account numbers and portfolio allocation chart.
- **Transfer & Teller Desk**: Atomic double-entry fund transfers with live **recipient name verification**, cash deposit, cash withdrawal, and saved **Beneficiaries**.
- **Transaction History**: Search and filter by account, transaction type, date range, reference number, or counterparty.
- **Loans & EMI**: Live reducing-balance EMI calculator, loan applications (`PERSONAL`, `HOME`, `EDUCATION`, `BUSINESS`, `CAR`), approval tracking, and online repayments.
- **FDR & DPS Wealth Plans**: Open Fixed Deposit Receipts and Monthly Savings Schemes, pay installments, and encash at maturity or early.
- **Official Bank Statements**: Preview, print (`@media print`), download as **CSV**, or download as a real generated **PDF** (`%PDF-1.4`).
- **Profile & Security**: Update personal profile and change password (salted `scrypt` hashing with `timingSafeEqual`).

### Administrator Console
- **Bank Overview**: Institution-wide deposits, loan portfolio, pending approvals, FDR/DPS pool, customer count, cashflow chart, and deposit distribution.
- **Customer Directory**: View all customers and activate/suspend access in real time.
- **All Accounts**: Freeze/activate accounts, post teller cash deposits, and export PDF statements.
- **Loan Approvals**: Filter applications, approve (auto-disburses principal atomically into the customer's account), or reject with notes.
- **Global Ledger & Audit Logs**: Real-time monitoring across every account plus an immutable security/operational audit trail.

## Quick Start

```bash
cd bank-management-system
node server.js
```

Open **http://127.0.0.1:3000** in your browser:
1. On first run, the **First-Time Administrator Setup** screen appears automatically. Create your real Admin account (this screen permanently locks once initialized).
2. Customers can open real accounts anytime via **Open Account** on the login page.
3. Open two browser tabs/windows (e.g., Sender & Receiver, or Admin & Customer) to see live real-time updates across both screens!

### Useful Commands
```bash
npm start                                                  # Start the server
npm run dev                                                # Start with auto-reload
npm run reset-db                                           # Reset to a clean empty database
npm run create-admin -- "Name" "email" "password" [phone]  # Create an admin via CLI
npm test                                                   # Run end-to-end real-time smoke tests
```

## Deploy on Render

This repository includes a production `Dockerfile` (`node:24-slim` with built-in `node:sqlite`) and a `render.yaml` Blueprint for one-click deployment with **full real-time SSE support**:

1. Sign in at [render.com](https://render.com) with your GitHub account.
2. Click **New +** -> **Blueprint** (or **Web Service**) and select `adiba2003/bank-management-system`.
3. Render automatically reads `render.yaml` and builds the Docker image, sets `HOST=0.0.0.0`, configures the `/api/health` check, and launches your live HTTPS URL.

> **Note on data persistence:** Render's **Free** web tier uses an ephemeral filesystem (so SQLite data resets when the service sleeps/redeploys). To keep SQLite data permanently on Render, switch the service plan to **Starter** and uncomment the `disk` section mounted at `/app/data` in `render.yaml`.

## Project Structure

```text
bank-management-system/
├── server.js          # HTTP server, static file serving & graceful SSE shutdown
├── src/
│   ├── config.js      # Bank metadata, rates, limits & paths
│   ├── db.js          # SQLite schema & atomic transaction helper
│   ├── realtime.js    # Server-Sent Events (SSE) pub/sub hub
│   ├── security.js    # Password hashing, session tokens, EMI/FDR/DPS math
│   ├── pdf.js         # Zero-dependency PDF 1.4 bank statement generator
│   ├── routes.js      # Complete REST API + first-time setup + live SSE events
│   └── setup.js       # CLI database reset & admin creation utility
├── public/
│   ├── index.html     # App shell
│   ├── styles.css     # Responsive design system, live pill & print stylesheet
│   └── app.js         # SPA views, charts, calculators & EventSource sync client
└── tests/
    └── smoke.test.js  # End-to-end real-time verification suite
```
