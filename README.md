# Telegram Daily Issue Report Automation System

Automated daily collection, review, and **Word (`.docx`) / PDF (`.pdf`)** report generation for IT & ERP support issues reported in Telegram groups.

---

## Features
- **Daily Collection by Date (`Asia/Phnom_Penh`, UTC+7)**: Organizes every issue into its exact calendar date. Yesterday's records and exports are preserved permanently.
- **Structured Telegram Message Parser**:
  - Automatically extracts **Group**, **Reported By**, **Request Time** (e.g. `11:46 AM` or `Thursday 5:33PM`), **Reason**, **Solve Date**, and **Status** (`Fixed` / `Not yet fix`).
  - Automatically downloads attached screenshots, handles **edited Telegram messages**, and links **reply updates** (e.g. `Fixed 2:30 PM`) without creating duplicates.
- **Customizable Bot Controls (in Settings)**:
  - **Bot Working Days**: `Every Day`, `Monday – Friday`, or `Weekend`.
  - **Collection End Time**: Set a daily cutoff or click **Whole Day (`23:59`)**.
  - **Require Image for New Issues**: Ignore text-only casual chat messages.
  - **Bot Heart Reaction (❤️)**: `Auto react ❤️ when Approved`, `Auto react ❤️ when Collected`, or `Disable`.
  - **Auto-Export & Auto-Send to Telegram**: Automatically generate `.docx` and send it to your authorized Telegram group(s) at your scheduled time.
- **Word (`.docx`) & PDF (`.pdf`) Export**:
  - Landscape layout with **RMA Cambodia** logo on page 1, colored summary (`Reporting Date | Total Receives | Total Fixed | Total Pending`), and 8 columns (`No | Issue/Request | Group | Reported By | Reason | Request Date | Solve Date | Status`) with embedded screenshots.
  - Web Preview modal before downloading.
- **Security & Admin Tools**:
  - Scrypt password hashing, HMAC-signed session tokens, rate-limited login, **My Profile** editor, **1-click Database Backup & Restore**, multi-select delete with 5-second **Undo**, and masked tokens/Chat IDs with Eye toggles.

---

## Local Development (Windows)

### 1. Prerequisites
- **Node.js v24+** (uses built-in `node:sqlite`, no native C++ compilation required)

### 2. Install & Build
```powershell
npm install
npm --prefix client install
npm run client:build
```

### 3. Configure Environment Variables (`.env`)
Copy `.env.example` to `.env` and fill in your own values (never commit `.env` to Git):
```env
PORT=3000
NODE_ENV=development
APP_SECRET=xxx
ADMIN_USERNAME=admin
ADMIN_PASSWORD=xxx
ADMIN_DISPLAY_NAME=xxx
TELEGRAM_BOT_TOKEN=xxx
TELEGRAM_USE_POLLING=true
DEFAULT_TIMEZONE=Asia/Phnom_Penh
DEFAULT_EXPORT_TIME=14:30
```

For local operation, keep `TELEGRAM_USE_POLLING=true`, leave `TELEGRAM_WEBHOOK_URL` empty, and use the local SQLite database at `storage/database.sqlite`. The app stores issues, settings, attachments, and exports on this computer; settings are written to SQLite before the API confirms they were saved. Create database backups from **Settings & Backups**.

### 4. Run Locally
```powershell
npm start
```
Open `http://localhost:3000` in your browser.

Keep the terminal and computer awake while collecting Telegram messages. Closing the terminal, shutting down the computer, or losing internet access stops collection.

### 5. Run Automated Tests
```powershell
npm test
```

---

## Telegram Bot Setup
1. Open `@BotFather` in Telegram, run `/newbot`, and copy your token (`xxx`).
2. Run `/setprivacy` -> select your bot -> **Disable** so the bot can read group messages.
3. Add the bot to your Telegram support group as an admin.
4. Enter your token in `.env` (`TELEGRAM_BOT_TOKEN=xxx`) or in **Telegram & Groups** in the dashboard.
5. Add your group's Chat ID (e.g. `-100xxxxxxxxxx`) under **Authorized Telegram Groups**.
