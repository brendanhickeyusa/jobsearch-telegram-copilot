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

3. **Make it yours**:
   ```bash
   cp voice.config.example.ts voice.config.ts   # gitignored — same pattern as .env.local
   ```
   Edit your new `voice.config.ts`. This is the one place your outreach voice
   lives: your positioning, your templates, your red lines, your portfolio
   link. The defaults are placeholders; the drafter is only as good as what
   you put here. Being gitignored means it's safe to personalize even on a
   public fork — it never gets committed or pushed.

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
  **news** (Google News RSS per tier-A company, 30-min cache) and **jobs**,
  plus serves the [dashboard](#dashboard-crmdashboardhtml) at `/dashboard`.
- **`crm/jobs-scan.ts`** polls the public, keyless JSON APIs of
  **Greenhouse / Lever / Ashby** boards for every company with a `careers`
  config, filters titles by your `roleKeywords`, and tracks the new → closed
  lifecycle that powers the digest's NEW ROLES section.
- **`crm/data.json`** is the whole database. Edit it in any editor, ask
  Claude Code to update it ("mark Acme as interviewing", "add this contact"),
  or regenerate it with [`crm/PROMPT.md`](crm/PROMPT.md). Writes are atomic;
  due-list/gauge fields are derived, so there's nothing to keep in sync.

## LinkedIn connections import

If you've exported your LinkedIn connections (Settings & Privacy > Data
privacy > Get a copy of your data > **Connections**), you can cross-reference
them against your pipeline:

```
npm run import-linkedin -- path/to/Connections.csv          # dry run — prints matches, writes nothing
npm run import-linkedin -- path/to/Connections.csv --apply  # writes the matches to crm/data.json
```

Always run it without `--apply` first and read the printed matches before
applying — this writes directly to your pipeline. It checks each connection
against your CRM contacts and companies in two tiers:

- **Confirmed 1st-degree** — the connection's name *and* company both match
  a contact → sets `degree: "1st"` on that contact (the strongest signal the
  CRM has; these contacts now sort to the top of the digest and `pipeline`'s
  "warmest pending").
- **Flagged for review** — the name matches a contact but the company
  doesn't corroborate it → recorded as a `tags` entry for you to eyeball
  (common-name collisions are the risk here, so this never auto-applies).
- **Warm path** — no contact name match, but the connection works at a
  company in your CRM → added to that company's contacts' `warm_paths`
  ("I know someone here").

Your `Connections.csv` export is personal data — it's gitignored
(`Connections.csv`, `*.linkedin.csv`) so it can never be committed by accident.

## Location policy (job scanner)

By default `npm run jobs-scan` tracks every listing matching `roleKeywords`,
wherever it's based. If you only want listings in your own geography, add an
optional `locationPolicy` to `settings` in `crm/data.json`:

```jsonc
"settings": {
  "roleKeywords": ["account executive"],
  "locationPolicy": {
    "allow": ["san francisco", "bay area", "remote us", "us"],
    "deny": ["emea", "uk", "canada", "australia", "india", "germany"],
    "remoteIndicators": ["remote"]
  }
}
```

Leave `locationPolicy` unset (or omit it) for no filtering — same
default-open behavior as an empty `roleKeywords` list. When it's set:

- A listing matching `deny` is dropped entirely — never written to
  `crm/data.json`, same as a title that doesn't match `roleKeywords`.
- A listing matching neither `allow` nor `deny`, and not remote, is also
  dropped (deny-unless-allowed, not allow-unless-denied — job boards'
  structured location fields are unreliable enough that silently letting
  ambiguous listings through is the wrong default).
- A remote listing with no country signal either way is kept but tagged
  `location_unclear` (❓loc in the digest/`jobs`) — worth a human glance,
  not hidden.
- Evergreen "talent pool / talent community" postings (not a live req) are
  tagged `talent_pool` (🗂️ in the digest/`jobs`) rather than hidden.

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
                 "status": "new",
                 "tags": [] }],           // optional: "talent_pool" | "location_unclear"
  "newCount": 1, "closedRecently": 0 }
```

### `POST /api/draft` (optional — powers the dashboard's Draft for)
`{ "contactId": 10 }` →
```jsonc
{ "contactId": 10, "contactName": "Jane Doe", "companyName": "Acme",
  "variantA": "…", "variantB": "…", "warnA": false, "warnB": false }
```
Same drafter as the bot's `draft for <name>` (`src/draft.ts`). If the contact
has a `flag` set, this refuses instead of calling the LLM: `403`
`{ "error": "refused", "flag": "…" }`. Requires `OPENROUTER_API_KEY` in
`.env.local` — same key the bot's drafter already uses.

### `GET /dashboard` (optional — serves crm/dashboard.html)
Not a JSON endpoint — returns the dashboard's HTML directly.

## Dashboard (`crm/dashboard.html`)

A single static HTML file — vanilla JS/CSS, no framework, no build step —
served by the bundled starter CRM at `GET /dashboard`. It's a second, richer
control surface over the exact same data and actions as the Telegram bot, for
when you want to browse the whole pipeline rather than read a digest.

**Deploying it is just running the CRM**: there's nothing to build or host
separately. With `npm run crm` running, open
[http://127.0.0.1:4477/dashboard](http://127.0.0.1:4477/dashboard) in a
browser on the same machine. The page fetches `/api/data` and `/api/jobs`
from whatever origin served it, so it only works pointed at a CRM that's
actually running.

- **Pipeline** — Table view (sortable: company, contact, persona, status,
  last touch, days since, touch count, priority ⭐ 1st-degree / 🤝 warm path)
  with a status filter, or Kanban (columns = the 7 pipeline statuses).
- **New Roles** — company, title, location, `talent_pool`/`location_unclear`
  badges, link to the posting; sorted the same way as the digest (1st-degree
  and warm-path companies first).
- **Command bar** — Due, Pipeline, Reply from `<contact>`, Applied to
  `<company>`, Draft for `<contact>` (LLM draft, then "Logged: sent A/B" to
  record the exact text as an outbound touch) — same underlying `/api/touch`
  and `/api/status` calls the bot uses, so anything you do here shows up in
  Telegram and vice versa.

**No auth, on purpose** — same trust model as the rest of this API: it
assumes you're running it on your own machine and only ever hitting
`127.0.0.1`. Don't expose port 4477 (or the CRM generally) to a network or
the public internet; there's no login and no per-request check. If you want
remote access, put it behind something you already trust for that (an SSH
tunnel, a Tailscale/VPN network, or a reverse proxy you've added auth to
yourself) — this project doesn't ship any of that.

## Bot commands

- `due` — today's due list with nudge buttons
- `pipeline` — status counts, week gauge, warmest pending contact
- `jobs` — full new-roles list, one line per company (count + a link to one
  live listing) — the digest's own NEW ROLES section only ever shows a
  handful of listings, so this is where you see everything currently tracked
- `reply from <name> <optional note>` — log an inbound reply (with confirm button)
- `applied to <company>` — mark a company applied
- `draft for <name>` — two DM variants (A: tighter, B: hook-led), each with a
  **"Logged: sent A/B"** button that records the exact text as an outbound touch

The digest's NEW ROLES section (and `jobs`) show at most one listing per
company — the newest one — so a company with dozens of near-duplicate
postings (regional/vertical variants of the same role) can't crowd out every
other company in the pipeline. If you've imported LinkedIn connections (see
below), companies with a confirmed 1st-degree contact sort to the top, then
companies where you have any warm path in, then newest-first.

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
