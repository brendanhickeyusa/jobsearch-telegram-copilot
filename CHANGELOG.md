# Changelog

## 2026-07-20

- **`jobs` bot command** — full new-roles list grouped by company (`src/digest-lib.ts`'s `composeJobsSummary`, wired into `workers/bot-worker.ts`). The digest's "NEW ROLES" preview only ever shows a handful of listings; this surfaces everything currently tracked.
- **Digest "NEW ROLES" no longer dominated by one company** — `composeNewRolesLines()` now shows at most one listing per company (newest per company wins) instead of the newest N listings overall, so a board with dozens of near-duplicate postings (e.g. a large company's regional/vertical AE variants) can't crowd out every other company.
- **LinkedIn connections import** — `npm run import-linkedin -- path/to/Connections.csv [--apply]` (`scripts/import-linkedin.ts`). Cross-references an exported LinkedIn `Connections.csv` against `crm/data.json`:
  - Name + company match → `degree: "1st"` (confirmed direct line)
  - Name match only, company unconfirmed → flagged in `tags` for manual review
  - Company match only (no contact name match) → adds a `warm_paths` entry
  - `Connections.csv` / `*.linkedin.csv` are now gitignored — never commit this personal data export.
- **Location policy for the job scanner** (`crm/location-policy.ts`) — optional `settings.locationPolicy` (`allow`/`deny`/`remoteIndicators` substring lists) in `crm/data.json`. Unset = no filtering (same default-open behavior as an empty `roleKeywords`). When set, `crm/jobs-scan.ts` excludes denied-location listings entirely and tags ambiguous ones `location_unclear`; postings matching a "talent pool / talent community" title pattern are tagged `talent_pool` (evergreen, not a live req) rather than hidden.
- **Digest/pipeline now prioritize warm signal** — `composeNewRolesLines()` and `findWarmestPending()` (`src/digest-lib.ts`) rank companies/contacts with a confirmed 1st-degree connection first, then any `warm_paths`, before falling back to newest-first / most-paths tie-breaks.
- Plumbing: `Contact.tags` and `JobListing.tags` added to `crm/store.ts` / `src/api.ts`; `tsconfig.json` now includes `scripts/**/*.ts`.
- **Fixed: `scripts/import-linkedin.ts` silently did nothing on Windows.** Its "am I the entry point" check compared `import.meta.url` (`file:///C:/...`, forward slashes) against `` `file://${process.argv[1]}` `` (`C:\...`, backslashes) — these never matched, so `main()` never ran, with no error and exit code 0. Fixed by comparing `fileURLToPath(import.meta.url)` against `resolve(process.argv[1])` instead (both normalized filesystem paths).

## 2026-07-20 (later)

- **Extracted `src/draft.ts`** — `draftVariants()` (the LLM call that produces the two DM variants) and its flag-check (throws `DraftRefusedError` for a flagged contact) moved out of `workers/bot-worker.ts` into a shared module, so the bot and the new CRM dashboard use one implementation instead of two copies. Pure extraction — the bot's behavior (messages, refusal text, LLM-error handling) is unchanged.
- **CRM dashboard** (`crm/dashboard.html`, served at `GET /dashboard`) — a single static file, vanilla HTML/JS/CSS, no framework, no build step. Fetches `/api/data` and `/api/jobs` from the same origin. No auth (assumes localhost-only, same trust model as the rest of the CRM API):
  - **Pipeline** — Table view (sortable columns: company, contact, persona, status, last touch, days since, touch count, priority ⭐/🤝) with status filtering, or Kanban view (columns = the 7 status values, cards show company + contact + priority icon).
  - **New Roles** — company, title, location, `talent_pool`/`location_unclear` tags as badges, link to the posting; sorted with 1st-degree/warm-path companies first. This tiering logic is duplicated client-side from `warmCompanyTiers()` in `src/digest-lib.ts` (the static file can't import server code) — keep the two in sync if the rule changes.
  - **Command bar** — Due / Pipeline (re-render already-fetched data), Reply from `<contact>` (picker + optional note → `POST /api/touch`, inbound), Applied to `<company>` (picker → `POST /api/status`), Draft for `<contact>` (picker → `POST /api/draft` → both variants with "Logged: sent A/B" buttons → `POST /api/touch`, outbound).
- **New route: `POST /api/draft`** (`crm/server.ts`) — calls the extracted `draftVariants()`; same flag-check-refuses behavior as the bot (403 with the flag reason). Needed `.env.local` (`OPENROUTER_API_KEY`) loaded in `crm/server.ts`, which previously never touched the LLM and so never loaded it.
