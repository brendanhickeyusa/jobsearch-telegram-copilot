# Jobsearch Telegram Copilot

A Telegram copilot for running a **systematic job search** on top of your own
local CRM. Four small workers turn a contact/company database into a daily
operating rhythm:

<p align="center"><img src="docs/screenshots/digest.png" width="440" alt="Morning digest: due follow-ups, weekly gauge, new roles, news hooks, one-tap nudge buttons"></p>

| Worker | Schedule | What it does |
|---|---|---|
| `workers/digest-worker.ts` | daily (e.g. 8:00) | Pushes a morning digest: due follow-ups, weekly outbound gauge, new roles, news hooks — with one-tap **"Logged nudge → Name"** buttons |
| `workers/bot-worker.ts` | always on | Long-polls the bot: `due`, `pipeline`, `reply from <name>`, `applied to <company>`, `draft for <name>` (two LLM-drafted DM variants in your voice), plus all button taps |
| `workers/hook-scout.ts` | nightly (e.g. 7:30) | Triages CRM news headlines with one batched LLM call: real outreach triggers (funding, launches, exec moves) get a one-line angle + score, written to `hooks.json` for the digest |
| `workers/weekly-review.ts` | Sundays | Computes the week's stats in code (LLM only writes the narrative), proposes the next 15 untouched high-value contacts, and lets you **lock the list** — the daily digest then tracks "k of 15 touched" |

Everything is **safe-by-default**: CRM offline, missing env, LLM failure — all
degrade to a log line or a graceful Telegram reply, never a crashed scheduled run.

## What it looks like

| `draft for <name>` | Sunday review |
|---|---|
| ![Two LLM-drafted DM variants with logged-sent buttons](docs/screenshots/draft.png) | ![Weekly stats, narrative, proposed next 15 with lock button](docs/screenshots/weekly-review.png) |

| `due` | `pipeline` + `reply from <name>` |
|---|---|
| ![Due list with nudge buttons](docs/screenshots/due.png) | ![Pipeline summary](docs/screenshots/pipeline.png) ![Reply logging confirm flow](docs/screenshots/reply-log.png) |

*All screenshots are real composer output rendered with demo data — regenerate
them any time with `npx tsx demo/render.ts` + headless Chrome.*

### What install looks like

Five commands and the starter CRM is serving your pipeline on localhost:

| Terminal | `127.0.0.1:4477/api/data` |
|---|---|
| ![Install and run session: npm install, find-chat-id, crm, jobs-scan, digest, bot](docs/screenshots/install-terminal.png) | ![The starter CRM's live JSON API in a browser](docs/screenshots/crm-api.png) |

### Pair it with a local board (optional)

The digest's **Open board** button and footer link point at whatever
`DASHBOARD_URL` you set — any local dashboard works. For inspiration, here's
the author's own local board (a separate ~small static-HTML + SQLite app, not
included in this repo) running against the same CRM data model, shown with
demo data:

<p align="center"><img src="docs/screenshots/board-home.png" width="760" alt="Local job-search HQ dashboard: due today, pipeline, gauge, recent activity, tier-A news"></p>
<p align="center"><img src="docs/screenshots/board-map.png" width="760" alt="Relationship map: companies and contacts by tier with persona color-coding"></p>

| Companies CRM view | Jobs scanner view |
|---|---|
| ![Companies grouped by tier with status chips](docs/screenshots/board-companies.png) | ![Job listings with fit criteria and track/seen/dismiss actions](docs/screenshots/board-jobs.png) |

```
┌────────────┐   GET /api/data, /api/news, /api/jobs   ┌───────────────┐
│ Your CRM   │◄────────────────────────────────────────┤ digest-worker │──► Telegram (morning card)
│ (any stack,│                                         ├───────────────┤
│ local HTTP │◄────────────────────────────────────────┤ hook-scout    │──► hooks.json
│ API)       │   POST /api/touch, /api/status          ├───────────────┤
│            │◄────────────────────────────────────────┤ bot-worker    │◄─► Telegram (commands + buttons)
│            │◄────────────────────────────────────────┤ weekly-review │──► Telegram (Sunday review)
└────────────┘                                         └───────────────┘
```

## Quickstart with Claude Code

The fastest path: clone this repo, open it in [Claude Code](https://claude.com/claude-code),
and say **"set me up"**. The bundled [CLAUDE.md](CLAUDE.md) walks the agent
through the whole thing — bot creation, env config, a short interview to fill
in your outreach voice, and it can even **generate a minimal starter CRM** for
you if you don't have one. Manual setup below.

## Setup

1. **Install**
   ```bash
   npm install
   ```

2. **Create a dedicated Telegram bot** with [@BotFather](https://t.me/BotFather).
   It must have **no other consumer** — Telegram allows one `getUpdates` poller
   per token. DM your new bot once ("hi"), then:
   ```bash
   cp .env.example .env.local   # fill in TELEGRAM_BOT_TOKEN + OPENROUTER_API_KEY
   npm run find-chat-id         # prints your chat id → set TELEGRAM_CHAT_ID
   ```

3. **Make it yours** — edit [`voice.config.ts`](voice.config.ts). This is the
   one place your outreach voice lives: your positioning, your templates, your
   red lines, your portfolio link. The defaults are placeholders; the drafter
   is only as good as what you put here.

4. **Start the CRM** — a full reference CRM is included:
   ```bash
   npm run crm
   ```
   First run creates `crm/data.json` (gitignored — it's your pipeline) from
   the example seed. **Don't fill it in by hand**: paste
   [`crm/PROMPT.md`](crm/PROMPT.md) into Claude or ChatGPT and it will
   research your target companies, find real contacts with real hooks, and
   output the whole file. (Already have your own CRM? Point `CRM_API_URL` at
   it — contract below.)

5. **Run**
   ```bash
   npm run bot            # long-running listener
   npm run digest         # one-shot: send the morning digest now
   npm run jobs-scan      # one-shot: pull live listings from Greenhouse/Lever/Ashby
   npm run hook-scout     # one-shot: triage news into hooks.json
   npm run weekly-review  # one-shot: send the Sunday review
   ```
   Schedule the one-shots with cron / launchd / systemd timers, and keep the
   bot worker + CRM alive with your supervisor of choice (launchd `KeepAlive`,
   systemd `Restart=always`, pm2, …).

## What install looks like

The whole stack is local — a terminal session and a JSON API on
`127.0.0.1:4477`. This is your machine two minutes after cloning:

<p align="center"><img src="docs/screenshots/install-terminal.png" width="720" alt="Terminal session: npm install, find-chat-id, starting the CRM, jobs-scan pulling live listings, digest sent, bot polling"></p>

<p align="center"><img src="docs/screenshots/crm-api.png" width="720" alt="Browser at 127.0.0.1:4477/api/data showing the starter CRM's live JSON: companies, contacts, due list, weekly gauge"></p>

*The API screenshot is a real response from the running starter CRM
(`npm run crm` + `npx tsx demo/render-local.ts` regenerates both).*

## The starter CRM (`crm/`)

Zero extra dependencies — `node:http` + one human-readable JSON file:

- **`crm/server.ts`** implements the *entire* contract below, including live
  **news** (Google News RSS per tier-A company, 30-min cache) and **jobs**.
- **`crm/jobs-scan.ts`** polls the public, keyless JSON APIs of
  **Greenhouse / Lever / Ashby** boards for every company with a `careers`
  config, filters titles by your `roleKeywords`, and tracks the new → closed
  lifecycle that powers the digest's NEW ROLES section.
- **`crm/data.json`** is the whole database. Edit it in any editor, ask
  Claude Code to update it ("mark Acme as interviewing", "add this contact"),
  or regenerate it with [`crm/PROMPT.md`](crm/PROMPT.md). Writes are atomic;
  due-list/gauge fields are derived, so there's nothing to keep in sync.

## CRM API contract

The bundled starter CRM speaks this contract, but the workers don't care who
serves it — any local HTTP service (SQLite + Express, Airtable proxy,
whatever) works. Only the first two endpoints are required — the rest degrade
silently when absent.

### `GET /api/data` (required)
```jsonc
{
  "companies": [{ "id": 1, "name": "Acme", "tier": "A", "track": null,
                  "role_title": "Forward Deployed Engineer", "status": "targeted" }],
  "contacts":  [{ "id": 10, "company_id": 1, "name": "Jane Doe", "title": "Eng Manager",
                  "persona": "hiring_manager",      // or "recruiter" | "peer" | ...
                  "degree": "2nd", "connection_status": "requested",
                  "lastDirection": "outbound",       // "inbound" = awaiting your reply
                  "lastTouchAt": "2026-07-10T09:00:00Z", "touchCount": 2,
                  "touches": [{ "channel": "linkedin_message", "direction": "outbound",
                                "message": "…", "touched_at": "2026-07-10T09:00:00Z" }],
                  "warm_paths": [], "hook": "her talk on eval tooling",  // optional
                  "confidence": "high", "flag": null }],                 // optional
  "due":       [{ "contact_id": 10, "contact_name": "Jane Doe", "company_name": "Acme",
                  "outbound_count": 2, "last_outbound_at": "2026-07-10T09:00:00Z",
                  "days_since_last_outbound": 5 }],
  "weeklyOutbound": 3,
  "weeklyCap": 15
}
```

### `POST /api/touch` (required)
`{ "contactId": 10, "channel": "linkedin_message", "direction": "outbound", "message": "…" }` → `200`

### `POST /api/status`
`{ "companyId": 1, "status": "applied" }` → `200`
(statuses used: `researching | targeted | applied | interviewing | offer | rejected | parked`)

### `GET /api/news?tier=A` (optional — powers NEWS/HOOKS + hook scout)
```jsonc
{ "items": [{ "title": "Acme raises $30M", "url": "https://…", "source": "TechCrunch",
              "publishedAt": "2026-07-17T12:00:00Z", "companyId": 1, "companyName": "Acme" }] }
```

### `GET /api/jobs` (optional — powers NEW ROLES)
```jsonc
{ "listings": [{ "id": 5, "company_name": "Acme", "title": "FDE", "url": "https://…",
                 "status": "new" }],
  "newCount": 1, "closedRecently": 0 }
```

## Bot commands

- `due` — today's due list with nudge buttons
- `pipeline` — status counts, week gauge, warmest pending contact
- `reply from <name> <optional note>` — log an inbound reply (with confirm button)
- `applied to <company>` — mark a company applied
- `draft for <name>` — two DM variants (A: tighter, B: hook-led), each with a
  **"Logged: sent A/B"** button that records the exact text as an outbound touch

## Design notes

- **The LLM never does arithmetic.** Stats are computed in code; the model only
  writes prose (DM drafts, hook angles, the weekly narrative) and every output
  passes through hard voice guards (word caps, em-dash rewriter, banned-word list).
- **State is tiny and file-based**: `~/.local/share/jobsearch-copilot/` holds the
  poll offset, `hooks.json`, and the locked week plan — all written atomically
  (tmp + rename), all safe to delete.
- **Security**: every Telegram update is checked against `TELEGRAM_CHAT_ID`
  before any handler runs; other chats are silently ignored.

## License

MIT
