/**
 * Shared compose/format/match logic for the digest — used by both
 * workers/digest-worker.ts (the morning push) and
 * workers/bot-worker.ts (the "/due"/"/pipeline" text commands and
 * button callbacks), so the two workers can't silently drift into two
 * different due-list formats.
 *
 * Deliberately dependency-light: no database, no queue, no LLM calls. Pure
 * functions over the CRM API's already-fetched JobsearchData, plus small
 * raw-fetch Telegram helpers (sendMessage with mixed url/callback keyboards,
 * editMessageReplyMarkup) kept here next to the composers that produce
 * their payloads.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  JobsearchCompany,
  JobsearchContact,
  JobsearchData,
  JobsearchDueRow,
  JobsearchJobsData,
  JobsearchNewsItem,
} from "./api";
import { esc, b, i, header, bullets, kv, card, pre } from "./tg-format";

/**
 * Optional link to your own dashboard/board UI (e.g. a local CRM web view).
 * When unset, the digest omits its footer link and "Open board" button.
 */
const DASHBOARD_URL = process.env.DASHBOARD_URL;

/** Shared on-disk state dir for the job-search bot track (offset, hooks, weekplan). */
export const JOBSEARCH_STATE_DIR = join(homedir(), ".local", "share", "jobsearch-copilot");

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}
export type InlineKeyboard = InlineButton[][];

// ============================================================
// Formatting helpers
// ============================================================

/** "Thursday Jul 17" */
export function formatHeaderDate(d = new Date()): string {
  const weekday = d.toLocaleDateString("en-US", { weekday: "long" });
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${weekday} ${date}`;
}

function dueLineText(row: JobsearchDueRow): string {
  const since =
    row.days_since_last_outbound != null ? `${row.days_since_last_outbound}d ago` : "no prior touch";
  return `${b(row.contact_name)} (${esc(row.company_name)}) — last touch ${esc(since)}, touch #${row.outbound_count}`;
}

/** "• Name (Company) — last touch Nd ago, touch #k", max 6, HTML-escaped. */
export function composeDueLines(data: JobsearchData, max = 6): string[] {
  if (data.due.length === 0) return [i("Nothing due. Cadence is clean.")];
  return data.due.slice(0, max).map((row) => `• ${dueLineText(row)}`);
}

/** Contacts whose last touch was inbound — i.e. awaiting your response. */
export function countAwaitingReplies(data: JobsearchData): number {
  return data.contacts.filter((c) => c.lastDirection === "inbound").length;
}

/** "OUT n/15 this week" (+ "m replies awaiting you" when computable). */
export function composeGaugeLine(data: JobsearchData): string {
  const gauge = `OUT ${data.weeklyOutbound}/${data.weeklyCap} this week`;
  const awaiting = countAwaitingReplies(data);
  if (awaiting > 0) {
    return `${gauge} · ${awaiting} ${awaiting === 1 ? "reply" : "replies"} awaiting you`;
  }
  return gauge;
}

/** "🔥 Company: title" as an HTML link, max 3. Empty array on no news. */
export function composeNewsLines(items: JobsearchNewsItem[], max = 3): string[] {
  return items.slice(0, max).map((it) => {
    // Live /api/news sends `companyName`; `company` kept as legacy fallback.
    const company = it.companyName ?? it.company;
    const label = company ? `${esc(company)}: ${esc(it.title)}` : esc(it.title);
    return `🔥 <a href="${esc(it.url)}">${label}</a>`;
  });
}

/** Company IDs with a confirmed 1st-degree contact, and separately with any warm_paths. */
function warmCompanyTiers(data: JobsearchData): { firstDegree: Set<string>; warm: Set<string> } {
  const firstDegree = new Set<string>();
  const warm = new Set<string>();
  for (const c of data.contacts) {
    const id = String(c.company_id);
    if (c.degree === "1st") firstDegree.add(id);
    if ((c.warm_paths?.length ?? 0) > 0) warm.add(id);
  }
  return { firstDegree, warm };
}

/**
 * "🆕 Company — title" as an HTML link, one per company (newest listing per
 * company wins) so a board with many near-duplicate postings (e.g. a large
 * company's regional/vertical AE variants) can't crowd out every other
 * company, max 8 companies. Newest-first by default (the /api/jobs response
 * is already ordered newest-first) — unless `data` is passed, in which case
 * companies with a confirmed 1st-degree contact sort first, then companies
 * with any warm_paths, then newest-first within each tier. Talent-pool and
 * location-unclear listings are tagged inline rather than hidden — still
 * real signal, just not a live req to act on cold. Empty array when there's
 * no fresh listings (or jobsData is undefined — CRM predates this endpoint).
 */
export function composeNewRolesLines(
  jobsData: JobsearchJobsData | undefined,
  data?: JobsearchData,
  max = 8,
  includeLocationDenied = false
): string[] {
  if (!jobsData || !jobsData.listings?.length) return [];

  const seenCompanies = new Set<string>();
  let perCompany = jobsData.listings.filter((l) => {
    if (l.status !== "new") return false;
    const tags = Array.isArray(l.tags) ? (l.tags as string[]) : [];
    if (!includeLocationDenied && tags.includes("location_denied")) return false;
    if (seenCompanies.has(l.company_name)) return false;
    seenCompanies.add(l.company_name);
    return true;
  });

  if (data) {
    const { firstDegree, warm } = warmCompanyTiers(data);
    const tier = (l: (typeof perCompany)[number]) => {
      const id = String(l.company_id ?? "");
      if (firstDegree.has(id)) return 0;
      if (warm.has(id)) return 1;
      return 2;
    };
    perCompany = [...perCompany].sort((a, b2) => tier(a) - tier(b2)); // stable — preserves newest-first within a tier
  }

  return perCompany.slice(0, max).map((l) => {
    const tags = Array.isArray(l.tags) ? (l.tags as string[]) : [];
    const icon = tags.includes("talent_pool") ? "🗂️" : "🆕";
    const suffix = tags.includes("location_unclear") ? " ❓loc" : tags.includes("location_denied") ? " 🚫loc" : "";
    return `${icon} <a href="${esc(l.url)}">${esc(l.company_name)} — ${esc(l.title)}</a>${suffix}`;
  });
}

/**
 * Full "new roles" list for the `jobs` bot command — one line per company
 * (grouped, not per-listing) so a board with dozens of near-duplicate
 * postings doesn't blow past Telegram's message length limit. Each line
 * links to one representative listing for that company.
 */
export function composeJobsSummary(jobsData: JobsearchJobsData | undefined, includeLocationDenied = false): string {
  if (!jobsData || !jobsData.listings?.length) {
    return card(header("🆕", "New roles"), i("Nothing tracked yet — run npm run jobs-scan."));
  }
  const byCompany = new Map<string, { count: number; url: string }>();
  let includedCount = 0;
  for (const l of jobsData.listings) {
    if (l.status !== "new") continue;
    const tags = Array.isArray(l.tags) ? (l.tags as string[]) : [];
    if (!includeLocationDenied && tags.includes("location_denied")) continue;
    includedCount++;
    const existing = byCompany.get(l.company_name);
    if (existing) existing.count++;
    else byCompany.set(l.company_name, { count: 1, url: l.url });
  }
  if (byCompany.size === 0) {
    return card(header("🆕", "New roles"), i("No new roles right now."));
  }
  const lines = [...byCompany.entries()]
    .sort((a, b2) => b2[1].count - a[1].count)
    .map(
      ([company, { count, url }]) =>
        `🆕 <a href="${esc(url)}">${esc(company)}</a> — ${count} new role${count === 1 ? "" : "s"}`
    );
  return card(header("🆕", `New roles (${includedCount} across ${byCompany.size} companies)`), lines.join("\n"));
}

// ============================================================
// hooks.json — written nightly by workers/hook-scout.ts (Hook
// Scout agent). Read here so the digest's NEWS/HOOKS section prefers a
// pre-scored outreach angle per headline when one exists and is fresh,
// falling back to the raw /api/news items otherwise. Never throws — a
// missing/stale/corrupt file is just treated as "no hooks yet."
// ============================================================

const HOOKS_FILE = join(JOBSEARCH_STATE_DIR, "hooks.json");
const HOOKS_FRESH_MS = 20 * 60 * 60 * 1000; // 20h

export interface JobsearchHook {
  company: string;
  title: string;
  url: string;
  angle: string;
  score: number;
}

interface HooksFileShape {
  generatedAt: string;
  hooks: JobsearchHook[];
}

/** Reads hooks.json if present and generated within the last 20h; null otherwise (never throws). */
export async function readFreshHooks(): Promise<JobsearchHook[] | null> {
  try {
    const raw = await readFile(HOOKS_FILE, "utf8");
    const parsed = JSON.parse(raw) as HooksFileShape;
    const generatedMs = new Date(parsed.generatedAt).getTime();
    if (!Number.isFinite(generatedMs)) return null;
    if (Date.now() - generatedMs > HOOKS_FRESH_MS) return null;
    return Array.isArray(parsed.hooks) ? parsed.hooks : null;
  } catch {
    return null; // no file yet, unreadable, or bad JSON — treat as absent
  }
}

/**
 * Hook-led news lines for the digest: prefers hooks.json (fresh, <20h),
 * top-3 by score, link on the company name. Falls back to the raw
 * /api/news items (composeNewsLines) when no fresh hooks file exists.
 */
export async function composeNewsLinesAsync(items: JobsearchNewsItem[], max = 3): Promise<string[]> {
  const hooks = await readFreshHooks();
  if (hooks && hooks.length > 0) {
    return [...hooks]
      .sort((a, b2) => b2.score - a.score)
      .slice(0, max)
      .map((h) => `🔥 <a href="${esc(h.url)}">${esc(h.company)}: ${esc(h.angle)}</a>`);
  }
  return composeNewsLines(items, max);
}

// ============================================================
// weekplan.json — written by workers/weekly-review.ts (Sunday
// Reviewer agent) when you tap "Lock this list" in Telegram. Read here
// so the digest can show progress against that locked list. Never
// throws — missing/stale/corrupt is just "no plan active."
// ============================================================

const WEEKPLAN_FILE = join(JOBSEARCH_STATE_DIR, "weekplan.json");
const WEEKPLAN_FRESH_MS = 8 * 24 * 60 * 60 * 1000; // 8 days

export interface WeekPlanContact {
  id: string | number;
  name: string;
  company: string;
}

export interface WeekPlanFileShape {
  lockedAt: string;
  contacts: WeekPlanContact[];
}

/** Reads weekplan.json if present and locked within the last 8 days; null otherwise (never throws). */
export async function readFreshWeekPlan(): Promise<WeekPlanFileShape | null> {
  try {
    const raw = await readFile(WEEKPLAN_FILE, "utf8");
    const parsed = JSON.parse(raw) as WeekPlanFileShape;
    const lockedMs = new Date(parsed.lockedAt).getTime();
    if (!Number.isFinite(lockedMs)) return null;
    if (Date.now() - lockedMs > WEEKPLAN_FRESH_MS) return null;
    if (!Array.isArray(parsed.contacts)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Best-effort touch timestamp reader — live CRM rows use `touched_at`, the typed shape says `at`; accept either. */
function touchTimestampMs(t: { touched_at?: unknown; at?: unknown }): number {
  const raw = (t.touched_at ?? t.at) as string | undefined;
  if (!raw) return NaN;
  return new Date(raw).getTime();
}

/** "THIS WEEK'S TARGETS: k of n touched" — counts locked-plan contacts with an outbound touch since lockedAt. */
export function composeWeekPlanProgressLine(plan: WeekPlanFileShape, data: JobsearchData): string {
  const lockedMs = new Date(plan.lockedAt).getTime();
  const contactById = new Map(data.contacts.map((c) => [String(c.id), c]));
  let touched = 0;
  for (const pc of plan.contacts) {
    const c = contactById.get(String(pc.id));
    if (!c) continue;
    const hit = (c.touches ?? []).some(
      (t) => t.direction === "outbound" && touchTimestampMs(t) >= lockedMs
    );
    if (hit) touched++;
  }
  return `THIS WEEK'S TARGETS: ${touched} of ${plan.contacts.length} touched`;
}

/** Per-due-contact nudge buttons (max 4) + the [Due list ✓ done] (+ optional [Open board]) row. */
export function composeDueButtons(data: JobsearchData, max = 4): InlineKeyboard {
  const rows: InlineKeyboard = data.due.slice(0, max).map((row) => {
    const firstName = row.contact_name.split(/\s+/)[0] || row.contact_name;
    return [{ text: `Logged nudge → ${firstName}`, callback_data: `js:nudge:${row.contact_id}` }];
  });
  const lastRow: InlineButton[] = [{ text: "Due list ✓ done", callback_data: "js:ack" }];
  if (DASHBOARD_URL) lastRow.push({ text: "Open board", url: DASHBOARD_URL });
  rows.push(lastRow);
  return rows;
}

export interface ComposedDigest {
  text: string;
  buttons: InlineKeyboard;
}

/**
 * Full digest v2 body (HTML parse mode) + its inline keyboard. Async because
 * it reads two small local state files (hooks.json, weekplan.json) — see
 * readFreshHooks()/readFreshWeekPlan() above; both degrade to "absent"
 * rather than throwing, so this never fails the 8am send over a missing file.
 */
export async function composeDigestV2(
  data: JobsearchData,
  newsItems: JobsearchNewsItem[],
  jobsData?: JobsearchJobsData
): Promise<ComposedDigest> {
  const sections: (string | false)[] = [
    header("📋", `JOB SEARCH — ${formatHeaderDate()}`),
    "",
    b("DUE TODAY"),
    composeDueLines(data).join("\n"),
    "",
    composeGaugeLine(data),
  ];

  const plan = await readFreshWeekPlan();
  if (plan) {
    sections.push("", composeWeekPlanProgressLine(plan, data));
  }

  const newRolesLines = composeNewRolesLines(jobsData, data);
  if (newRolesLines.length > 0) {
    const newCompanyCount = new Set(
      (jobsData?.listings ?? []).filter((l) => l.status === "new").map((l) => l.company_name)
    ).size;
    const countLabel =
      newCompanyCount > newRolesLines.length
        ? `${jobsData?.newCount ?? newRolesLines.length} across ${newCompanyCount} companies, showing ${newRolesLines.length}`
        : `${jobsData?.newCount ?? newRolesLines.length}`;
    sections.push("", b(`NEW ROLES (${countLabel})`), newRolesLines.join("\n"));
  }

  const newsLines = await composeNewsLinesAsync(newsItems);
  if (newsLines.length > 0) {
    sections.push("", b("NEWS/HOOKS"), newsLines.join("\n"));
  }

  if (DASHBOARD_URL) sections.push("", i(DASHBOARD_URL));

  return { text: card(...sections), buttons: composeDueButtons(data) };
}

/** Same due list + buttons, for the bot's "/due" text command (no header/news/footer). */
export function composeDueReply(data: JobsearchData): ComposedDigest {
  return {
    text: card(header("📇", "Due today"), composeDueLines(data).join("\n"), "", composeGaugeLine(data)),
    buttons: composeDueButtons(data),
  };
}

const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Contacts replied inbound within the last 7 days — best-effort, mirrors the digest v1 window logic. */
function repliesThisWeek(data: JobsearchData): number {
  const now = Date.now();
  return data.contacts.filter((c) => {
    if (c.lastDirection !== "inbound" || !c.lastTouchAt) return false;
    const t = new Date(c.lastTouchAt).getTime();
    return !Number.isNaN(t) && now - t <= RECENT_WINDOW_MS;
  }).length;
}

/** Highest-signal pending contact: confirmed 1st-degree beats everything, then most warm_paths, then 2nd-degree + a pending invite. */
export function findWarmestPending(data: JobsearchData): JobsearchContact | null {
  const candidates = data.contacts.filter(
    (c) =>
      c.degree === "1st" ||
      (c.warm_paths?.length ?? 0) > 0 ||
      (c.degree === "2nd" && /request/i.test(c.connection_status ?? ""))
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b2) => {
    const tierA = a.degree === "1st" ? 1 : 0;
    const tierB = b2.degree === "1st" ? 1 : 0;
    if (tierA !== tierB) return tierB - tierA;
    const scoreA = a.warm_paths?.length ?? 0;
    const scoreB = b2.warm_paths?.length ?? 0;
    if (scoreA !== scoreB) return scoreB - scoreA;
    // Tie-break: 2nd-degree-with-pending-request counts as a soft +1.
    const softA = a.degree === "2nd" && /request/i.test(a.connection_status ?? "") ? 1 : 0;
    const softB = b2.degree === "2nd" && /request/i.test(b2.connection_status ?? "") ? 1 : 0;
    return softB - softA;
  });
  return candidates[0];
}

/** Counts-by-status + week gauge + warmest pending contact, for "/pipeline". */
export function composePipelineSummary(data: JobsearchData): string {
  const byStatus = new Map<string, number>();
  for (const c of data.companies) {
    const status = c.status ?? "unknown";
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
  }
  const statusLines = [...byStatus.entries()]
    .sort((a, b2) => b2[1] - a[1])
    .map(([k, v]) => `${esc(k)}: ${v}`);

  const warmest = findWarmestPending(data);
  const companyById = new Map(data.companies.map((c) => [String(c.id), c.name]));

  return card(
    header("🧭", "Pipeline"),
    b("By status:"),
    bullets(statusLines),
    "",
    kv("Outbound this week", `${data.weeklyOutbound}/${data.weeklyCap}`),
    kv("Replies this week", repliesThisWeek(data)),
    warmest ? "" : false,
    warmest
      ? // kv() escapes its value itself — pass raw text, no inner esc() (would double-escape "&" etc).
        kv("Warmest pending", `${warmest.name} (${companyById.get(String(warmest.company_id)) ?? "unknown"})`)
      : false
  );
}

// ============================================================
// Drafter card (workers/bot-worker.ts's "draft for <name>")
// ============================================================

export interface DraftCardArgs {
  name: string;
  company: string;
  touchNumber: number;
  variantA: string;
  variantB: string;
  warnA?: boolean;
  warnB?: boolean;
}

/** "DRAFT — Name (Company) · touch #n" + both variants in <pre> blocks for clean copy/paste. */
export function composeDraftCard(args: DraftCardArgs): string {
  return card(
    header("✍️", `DRAFT — ${args.name} (${args.company})`, `touch #${args.touchNumber}`),
    "",
    b("Variant A — tighter"),
    pre(args.variantA),
    args.warnA ? i("⚠ over the length cap — sending best-effort") : false,
    "",
    b("Variant B — warmer, hook-led"),
    pre(args.variantB),
    args.warnB ? i("⚠ over the length cap — sending best-effort") : false
  );
}

// ============================================================
// Fuzzy name/company matching — token containment, pure string logic, no LLM.
// ============================================================

export function tokenize(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length >= 2);
}

function containmentScore(queryTokens: string[], targetTokens: string[]): number {
  let score = 0;
  for (const t of targetTokens) {
    if (queryTokens.some((q) => q === t || q.includes(t) || t.includes(q))) score++;
  }
  return score;
}

/** Contacts whose name tokens are contained in (or contain) the query, sorted best-first. */
export function fuzzyMatchContacts(data: JobsearchData, query: string): JobsearchContact[] {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return [];
  const scored = data.contacts
    .map((c) => ({ c, score: containmentScore(qTokens, tokenize(c.name)) }))
    .filter((x) => x.score > 0)
    .sort((a, b2) => b2.score - a.score);
  if (scored.length === 0) return [];
  const top = scored[0].score;
  return scored.filter((x) => x.score === top).map((x) => x.c);
}

/** Companies whose name tokens are contained in (or contain) the query, sorted best-first. */
export function fuzzyMatchCompanies(data: JobsearchData, query: string): JobsearchCompany[] {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return [];
  const scored = data.companies
    .map((c) => ({ c, score: containmentScore(qTokens, tokenize(c.name)) }))
    .filter((x) => x.score > 0)
    .sort((a, b2) => b2.score - a.score);
  if (scored.length === 0) return [];
  const top = scored[0].score;
  return scored.filter((x) => x.score === top).map((x) => x.c);
}

// ============================================================
// Raw Telegram send helpers — kept here next to the composers that produce
// their payloads (see src/telegram.ts for the one helper that doesn't fit).
// ============================================================

export interface RawTgConfig {
  botToken: string;
  chatId: string;
}

/**
 * sendMessage with HTML parse mode + a keyboard that may mix callback_data
 * and url buttons ("Open board" is a url button).
 * Falls back to plain text (buttons still attached) if HTML is ever rejected.
 */
export async function tgSendMessage(cfg: RawTgConfig, text: string, buttons?: InlineKeyboard): Promise<boolean> {
  async function post(parseMode: "HTML" | null): Promise<boolean> {
    const body: Record<string, unknown> = {
      chat_id: cfg.chatId,
      text,
      disable_web_page_preview: true,
    };
    if (parseMode) body.parse_mode = parseMode;
    if (buttons?.length) body.reply_markup = { inline_keyboard: buttons };
    const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  }
  try {
    if (await post("HTML")) return true;
    console.error("[jobsearch-bot] HTML send rejected, retrying as plain text");
    return await post(null);
  } catch (e) {
    console.error("[jobsearch-bot] send error:", (e as Error).message);
    return false;
  }
}

/** editMessageReplyMarkup — updates only the inline keyboard, leaving the message text/formatting untouched. */
export async function tgEditReplyMarkup(
  cfg: RawTgConfig,
  messageId: number,
  inlineKeyboard: InlineKeyboard
): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${cfg.botToken}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: cfg.chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: inlineKeyboard },
    }),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) {
    throw new Error(`editMessageReplyMarkup failed: ${data.description ?? res.status}`);
  }
}
