# Jobsearch Telegram Copilot — agent guide

You are helping the user set up and run their personal job-search Telegram
copilot. Read `README.md` for the architecture and the CRM API contract before
making changes.

## First-run setup (when `.env.local` does not exist)

When the user asks to get started ("set me up", "setup", "install"), walk them
through this end-to-end. Do the work for them wherever possible; only send
them elsewhere when a step genuinely requires their phone/browser.

1. **Install deps**: run `npm install`. `voice.config.ts` is gitignored (same
   pattern as `.env.local`) — if it doesn't exist yet, create it with
   `cp voice.config.example.ts voice.config.ts` before the next step, or
   `npm run typecheck` will fail on the missing import. Then run
   `npm run typecheck` to confirm a clean baseline.

2. **Telegram bot**: tell the user to open [@BotFather](https://t.me/BotFather)
   in Telegram, send `/newbot`, pick any name, and paste the token back here.
   Remind them this bot must be DEDICATED — nothing else may poll it.
   Create `.env.local` from `.env.example` with their token.

3. **Chat id**: ask the user to DM their new bot once (any message), then run
   `npm run find-chat-id` and write the printed id into `.env.local` as
   `TELEGRAM_CHAT_ID`.

4. **OpenRouter key**: ask for their key from https://openrouter.ai/keys and
   add it as `OPENROUTER_API_KEY`. The default model is cheap
   (`google/gemini-2.5-flash`); only suggest overriding `LLM_MODEL` if they ask.

5. **Voice config — interview, don't lecture.** `voice.config.ts` (your copy
   from step 1) ships as placeholders. Ask the user, conversationally:
   - current role + the one-line differentiator ("X who also Y")
   - location and portfolio/proof link (`HOOK_URL`)
   - red lines: topics never to mention, metrics they're NOT allowed to cite
   - one allowed metric/achievement, if any
   Then rewrite `SENDER_CONTEXT`, `VOICE_RULES`, and all four templates in
   their words. Read their answers back before writing.

6. **CRM**: ask whether they already have a CRM serving the contract in
   `README.md` (default `http://127.0.0.1:4477`).
   - If yes: set `CRM_API_URL` if non-default, then verify with a live curl of
     `GET /api/data` and confirm the shape matches.
   - If no: use the BUNDLED starter CRM — `npm run crm` (creates
     `crm/data.json` from the seed on first run). Then **seed their pipeline
     for them**: run the research flow in `crm/PROMPT.md` yourself — interview
     them for target role/company profile, use WebSearch to find real
     companies, real contacts, and real hooks (never invent people or hooks;
     `hook: null` beats a fabricated one), detect Greenhouse/Lever/Ashby slugs
     from careers pages, and write `crm/data.json` directly. Finish with
     `npm run jobs-scan` and confirm listings appear in `GET /api/jobs`.

7. **Verify**: run `npm run digest` — it should send a real digest to their
   Telegram (or log a clear skip reason). Then start `npm run bot` and have
   them send `due` to the bot. Don't declare success until they confirm a
   message arrived.

8. **Scheduling**: offer to set up their platform's scheduler —
   macOS launchd plists, Linux cron/systemd timers — for `digest` (daily
   morning), `hook-scout` (30 min before digest, only if their CRM serves
   `/api/news`), `weekly-review` (Sunday afternoon), and a keep-alive
   supervisor for `bot`.

## Ongoing rules

- **Never commit `.env.local`** or any token. If a token ever lands in a file
  that gets committed, tell the user to revoke it via BotFather/OpenRouter.
- `voice.config.ts` contains the user's personal positioning and is
  gitignored by default (`voice.config.example.ts` is the committed generic
  template) — it should never land in a commit. If you ever find it staged
  or already committed, stop and flag it rather than pushing.
- **One poller per bot token.** Never run two `bot-worker` instances, and stop
  the bot worker before running `find-chat-id` (getUpdates would 409-conflict).
- State lives in `~/.local/share/jobsearch-copilot/` (poll offset, hooks.json,
  weekplan.json). All safe to delete; the offset file resetting just replays
  recent updates.
- The LLM never does arithmetic here — stats are computed in code. Keep it
  that way when extending.
- After any code change: `npm run typecheck`. The messaging layer is
  Telegram-HTML; every dynamic value must pass through `esc()` (or the
  `b()/i()/kv()` helpers that escape internally — never double-escape).

## Ongoing pipeline management

`crm/data.json` is designed for YOU (the agent) to edit on the user's behalf:
"mark Acme as interviewing" (or `POST /api/status`), "add this contact I just
met", "flag John as do-not-contact", "retier Sample Systems to A". Rules:
- Never invent contacts, hooks, or `confidence: "high"` — research or ask.
- Keep ids unique and `company_id` references valid; leave `touches` alone
  (the bot writes those via `POST /api/touch`).
- The file is read per-request by the CRM — no restart needed after edits.

## Extending

Common asks and where they live:
- New bot command → `handleText()` grammar in `workers/bot-worker.ts`
- Digest sections → composers in `src/digest-lib.ts`
- Drafting behavior/voice → `voice.config.ts` (user-owned) and
  `draftVariants()` in `workers/bot-worker.ts`
- CRM client/shapes → `src/api.ts` (keep the "optional endpoints degrade
  silently" contract intact)
- Due-list / gauge / news / jobs logic → `crm/server.ts`; board scanning →
  `crm/jobs-scan.ts`
