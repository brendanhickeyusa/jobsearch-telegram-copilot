# Seed your pipeline with AI

Your pipeline lives in `crm/data.json` — plain JSON, made to be written by an
AI assistant. If you're in **Claude Code**, just say *"help me build my target
list"* and it will run this research with you and write the file directly.
Using **Claude/ChatGPT on the web**? Paste the prompt below, then save the
output as `crm/data.json` (it's created from `seed.example.json` on first run
— replacing it is fine).

---

## The prompt

> I'm running a systematic job search and need you to build my target pipeline
> as a JSON file.
>
> **About me:** [YOUR ROLE, e.g. "enterprise AE who also builds AI agent
> systems"]. I'm targeting **[TARGET ROLE(S), e.g. "Forward Deployed Engineer
> and technical GTM roles"]** at **[COMPANY PROFILE, e.g. "Series A–C AI
> infrastructure startups, US-remote or SF"]**.
>
> **Task 1 — companies.** Research 10–15 companies matching that profile.
> Tier them: `"A"` = dream-fit (5 max), `"B"` = strong fit, `"C"` = backup.
> For each, find the exact job title they're hiring for that matches me
> (`role_title`), and check whether their careers page runs on Greenhouse,
> Lever, or Ashby — if so, include `"careers": {"provider": "...", "slug":
> "..."}` (the slug is in the careers page URL, e.g.
> `boards.greenhouse.io/SLUG`, `jobs.lever.co/SLUG`, `jobs.ashbyhq.com/SLUG`).
> Set `"status": "targeted"` for tier A/B, `"researching"` for C.
>
> **Task 2 — contacts.** For each tier-A/B company, identify 1–3 real people
> worth contacting: the likely hiring manager, a recruiter, and/or a peer on
> the team. For each: `name`, `title`, `persona` (`"hiring_manager"`,
> `"recruiter"`, or `"peer"`), and — this matters most — a **hook**: one
> specific, recent, verifiable thing (a talk, post, podcast, launch they led)
> I can open a message with. If you can't find a real hook, set it to `null`
> (never invent one). Set `confidence` to `"high"` only when you're sure this
> person is currently in this role.
>
> **Output** a single JSON object matching this schema exactly — no markdown,
> no commentary:
>
> ```json
> {
>   "settings": { "weeklyCap": 15, "followUpDays": 4, "parkAfterTouches": 3,
>                 "roleKeywords": ["LOWERCASE SUBSTRINGS OF MY TARGET TITLES"] },
>   "companies": [{ "id": 1, "name": "", "tier": "A", "track": null,
>                   "role_title": "", "status": "targeted",
>                   "careers": { "provider": "greenhouse", "slug": "" } }],
>   "contacts":  [{ "id": 1, "company_id": 1, "name": "", "title": "",
>                   "persona": "hiring_manager", "degree": null,
>                   "connection_status": "none", "hook": null,
>                   "confidence": "medium", "flag": null, "warm_paths": [],
>                   "touches": [] }],
>   "jobs": []
> }
> ```
>
> Rules: ids are unique integers; every contact's `company_id` must exist;
> `touches` always starts empty; only include real, verifiable people and
> hooks.

---

## After seeding

1. Restart the CRM if it's running (`npm run crm`) — it re-reads the file per request, so usually no restart needed.
2. `npm run jobs-scan` to pull live listings for companies with a `careers` config.
3. Check your Telegram: `pipeline` shows the new counts, `due` will fill in as you log touches.
4. Update `degree` / `connection_status` / `warm_paths` yourself as you look people up on LinkedIn — that data feeds the weekly review's proposals.
