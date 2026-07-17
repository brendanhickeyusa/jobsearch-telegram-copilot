/**
 * Sunday Reviewer — weekly job-search performance review + next-week plan.
 *
 *   npx tsx workers/weekly-review.ts
 *
 * Run Sundays (e.g. 17:00) via cron/launchd/systemd. Reads the CRM's GET /api/data (see
 * src/api.ts), computes this week's stats purely in code (no
 * LLM for arithmetic — only the narrative paragraph is model-written), and
 * proposes the next 15 untouched high-value contacts to outreach in the
 * coming week. Sends one Telegram message via the dedicated job-search bot
 * with [Lock this list] / [Skip week] buttons.
 *
 * Cross-process handoff: the actual PendingIntent/callback handling lives in
 * the long-running workers/bot-worker.ts listener, a SEPARATE
 * process from this one-shot script. So the proposed contact list can't
 * live in an in-memory map here — it round-trips through
 * ~/.local/share/jobsearch-copilot/plan-pending.json instead (written right
 * before the Telegram send, read by the bot worker's js:plan:ok/no handler
 * when you tap a button). On "Lock this list", the bot worker writes
 * ~/.local/share/jobsearch-copilot/weekplan.json, which
 * src/digest-lib.ts's composeWeekPlanProgressLine() then
 * surfaces in the daily digest as "THIS WEEK'S TARGETS: k of 15 touched".
 *
 * Safe-by-default: CRM unreachable, or the dedicated bot not configured,
 * both log a note and exit 0 — this runs unattended and must never crash
 * loud. An LLM failure degrades to a plain templated narrative rather than
 * failing the whole review.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import {
  getJobsearchData,
  JobsearchApiError,
  type JobsearchData,
  type JobsearchContact,
  type JobsearchCompany,
  type JobsearchTouchRecord,
} from "../src/api";
import { jobsearchLLM } from "../src/llm";
import { VOICE_RULES, EXCLUDED_COMPANY_NAMES } from "../src/voice";
import { JOBSEARCH_STATE_DIR, tgSendMessage, type InlineKeyboard, type WeekPlanContact } from "../src/digest-lib";
import { esc, b, i, header, kv, bullets, card } from "../src/tg-format";

const LOG = "[jobsearch-weekly-review]";
const PLAN_PENDING_FILE = join(JOBSEARCH_STATE_DIR, "plan-pending.json");

const PROPOSED_COUNT = 15;
const PARK_THRESHOLD_TOUCHES = 3;
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

// ============================================================
// Stats
// ============================================================

/** Live CRM rows use `touched_at`; the typed JobsearchTouchRecord shape says `at` — accept either. */
function touchTimestampMs(t: JobsearchTouchRecord): number {
  const raw = (t.touched_at ?? t.at) as string | undefined;
  if (!raw) return NaN;
  return new Date(raw).getTime();
}

function isWithinWindow(ms: number, windowMs: number): boolean {
  return Number.isFinite(ms) && Date.now() - ms <= windowMs;
}

function outboundTouches(c: JobsearchContact): JobsearchTouchRecord[] {
  return (c.touches ?? []).filter((t) => t.direction === "outbound");
}

function inboundTouches(c: JobsearchContact): JobsearchTouchRecord[] {
  return (c.touches ?? []).filter((t) => t.direction === "inbound");
}

interface WeeklyStats {
  sends: number;
  cap: number;
  repliesThisWeek: number;
  replyRate: number; // repliesThisWeek / max(sends,1)
  acceptedCount: number;
  requestedOrBeyondCount: number;
  acceptRate: number;
  personaReplyRates: { persona: string; touched: number; replied: number; rate: number }[];
  parkCandidates: { contact: JobsearchContact; company: JobsearchCompany | undefined }[];
  untouchedHighValue: { contact: JobsearchContact; company: JobsearchCompany | undefined }[];
}

function computeStats(data: JobsearchData): WeeklyStats {
  // String-normalized keys — ids are typed string | number; a mismatch would silently drop companies.
  const companyById = new Map(data.companies.map((c) => [String(c.id), c]));

  const repliesThisWeek = data.contacts.filter((c) =>
    inboundTouches(c).some((t) => isWithinWindow(touchTimestampMs(t), RECENT_WINDOW_MS))
  ).length;
  const sends = data.weeklyOutbound;
  const replyRate = sends > 0 ? repliesThisWeek / sends : 0;

  const requestedOrBeyond = data.contacts.filter((c) =>
    ["requested", "connected", "replied"].includes(c.connection_status ?? "")
  );
  const accepted = requestedOrBeyond.filter((c) => ["connected", "replied"].includes(c.connection_status ?? ""));
  const acceptRate = requestedOrBeyond.length > 0 ? accepted.length / requestedOrBeyond.length : 0;

  const personaGroups = new Map<string, { touched: number; replied: number }>();
  for (const c of data.contacts) {
    const persona = c.persona ?? "unknown";
    const touched = outboundTouches(c).length > 0;
    if (!touched) continue;
    const replied = inboundTouches(c).length > 0 || c.connection_status === "replied";
    const g = personaGroups.get(persona) ?? { touched: 0, replied: 0 };
    g.touched += 1;
    if (replied) g.replied += 1;
    personaGroups.set(persona, g);
  }
  const personaReplyRates = [...personaGroups.entries()]
    .map(([persona, g]) => ({ persona, touched: g.touched, replied: g.replied, rate: g.touched > 0 ? g.replied / g.touched : 0 }))
    .sort((a, b2) => b2.touched - a.touched);

  const parkCandidates = data.contacts
    .filter((c) => outboundTouches(c).length >= PARK_THRESHOLD_TOUCHES && inboundTouches(c).length === 0)
    .map((c) => ({ contact: c, company: companyById.get(String(c.company_id)) }));

  const untouchedHighValue = data.contacts
    .filter((c) => {
      if ((c.touches?.length ?? c.touchCount ?? 0) > 0) return false;
      if (c.degree !== "2nd") return false;
      if (c.confidence !== "high") return false;
      if (c.flag && String(c.flag).trim()) return false;
      const company = companyById.get(String(c.company_id));
      if (!company) return false;
      if (EXCLUDED_COMPANY_NAMES.includes(company.name)) return false;
      if (company.status === "parked") return false;
      if (!["targeted", "applied"].includes(company.status ?? "")) return false;
      return true;
    })
    .map((c) => ({ contact: c, company: companyById.get(String(c.company_id)) }))
    .sort((x, y) => (y.contact.warm_paths?.length ?? 0) - (x.contact.warm_paths?.length ?? 0));

  return {
    sends,
    cap: data.weeklyCap,
    repliesThisWeek,
    replyRate,
    acceptedCount: accepted.length,
    requestedOrBeyondCount: requestedOrBeyond.length,
    acceptRate,
    personaReplyRates,
    parkCandidates,
    untouchedHighValue,
  };
}

// ============================================================
// Narrative (the one LLM call)
// ============================================================

async function buildNarrative(stats: WeeklyStats, weekLabel: string): Promise<string> {
  const personaLines = stats.personaReplyRates
    .map((p) => `${p.persona}: ${p.replied}/${p.touched} replied (${Math.round(p.rate * 100)}%)`)
    .join("; ");

  const system = `
${VOICE_RULES}

You write a short weekly job-search status narrative for the user. Use ONLY the
numbers given to you below — never invent a number, company name, or metric
that wasn't provided. Write 3-4 plain sentences, no bullet points, no
headers, no markdown. Flat, honest, no hype, no cheerleading, no "great
progress" filler — just what happened and what it implies for next week.
`.trim();

  const user = [
    `Week: ${weekLabel}`,
    `Outbound sends: ${stats.sends} of ${stats.cap} cap`,
    `Replies this week: ${stats.repliesThisWeek} (reply rate ${Math.round(stats.replyRate * 100)}% of this week's sends)`,
    `Connection accept rate: ${stats.acceptedCount}/${stats.requestedOrBeyondCount} (${Math.round(stats.acceptRate * 100)}%)`,
    personaLines ? `Per-persona reply rates: ${personaLines}` : "No persona-level touch data yet.",
    `Contacts at ${PARK_THRESHOLD_TOUCHES}+ outbound touches with no reply (park candidates): ${stats.parkCandidates.length}`,
    `Untouched high-value contacts available for next week: ${stats.untouchedHighValue.length}`,
  ].join("\n");

  try {
    const result = await jobsearchLLM(system, user, { temperature: 0.6, maxTokens: 300, timeoutMs: 30_000 });
    return result.text.trim();
  } catch (e) {
    console.error(`${LOG} narrative LLM failed, falling back to a plain templated summary:`, (e as Error).message);
    return (
      `${stats.sends} of ${stats.cap} outbound touches sent this week, ${stats.repliesThisWeek} replies. ` +
      `${stats.parkCandidates.length} contact(s) are at ${PARK_THRESHOLD_TOUCHES}+ touches with no reply and should be parked. ` +
      `${stats.untouchedHighValue.length} untouched high-value contacts are available for next week's batch.`
    );
  }
}

// ============================================================
// Message composition
// ============================================================

function formatWeekRange(): string {
  const now = new Date();
  const start = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const fmt = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${fmt(start)} - ${fmt(now)}`;
}

function composeStatsBlock(stats: WeeklyStats): string {
  const personaLines = stats.personaReplyRates.map(
    (p) => `${esc(p.persona)}: ${p.replied}/${p.touched} (${Math.round(p.rate * 100)}%)`
  );
  return card(
    kv("Sends", `${stats.sends}/${stats.cap}`),
    kv("Replies this week", `${stats.repliesThisWeek} (${Math.round(stats.replyRate * 100)}% of sends)`),
    kv("Connection accept rate", `${stats.acceptedCount}/${stats.requestedOrBeyondCount} (${Math.round(stats.acceptRate * 100)}%)`),
    personaLines.length ? b("Reply rate by persona:") : false,
    personaLines.length ? bullets(personaLines) : false,
    kv("Park candidates (3+ touches, no reply)", stats.parkCandidates.length)
  );
}

function composeProposedList(proposed: { contact: JobsearchContact; company: JobsearchCompany | undefined }[]): string {
  if (proposed.length === 0) return i("No untouched high-value contacts available this week.");
  return proposed
    .map((p, idx) => `${idx + 1}. ${esc(p.contact.name)} (${esc(p.company?.name ?? "unknown")})`)
    .join("\n");
}

// ============================================================
// plan-pending.json handoff (see file header)
// ============================================================

async function writePlanPending(token: string, weekLabel: string, contacts: WeekPlanContact[]): Promise<void> {
  await mkdir(dirname(PLAN_PENDING_FILE), { recursive: true });
  // tmp + atomic rename — the bot worker reads this file from another process,
  // so it must never observe a half-written JSON body.
  const tmp = `${PLAN_PENDING_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify({ token, weekLabel, contacts }), "utf8");
  await rename(tmp, PLAN_PENDING_FILE);
}

function newToken(): string {
  return randomBytes(6).toString("hex");
}

// ============================================================
// Main
// ============================================================

async function main() {
  let data: JobsearchData;
  try {
    data = await getJobsearchData();
  } catch (e) {
    if (e instanceof JobsearchApiError) {
      console.log(`${LOG} CRM unreachable, skipping: ${e.message}`);
      process.exit(0);
    }
    throw e;
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.log(`${LOG} TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — skipping.`);
    process.exit(0);
  }

  const stats = computeStats(data);
  const weekLabel = formatWeekRange();
  const narrative = await buildNarrative(stats, weekLabel);

  const proposed = stats.untouchedHighValue.slice(0, PROPOSED_COUNT);
  const planToken = newToken();
  const planContacts: WeekPlanContact[] = proposed.map((p) => ({
    id: p.contact.id,
    name: p.contact.name,
    company: p.company?.name ?? "unknown",
  }));
  await writePlanPending(planToken, weekLabel, planContacts);

  const text = card(
    header("📊", `WEEK REVIEW — ${weekLabel}`),
    "",
    composeStatsBlock(stats),
    "",
    // LLM output is data, not markup — must be escaped or one stray "<"/"&"
    // from the model makes Telegram reject the whole HTML message.
    esc(narrative),
    "",
    b(`PROPOSED NEXT ${proposed.length}`),
    composeProposedList(proposed)
  );

  const buttons: InlineKeyboard = [
    [
      { text: "Lock this list", callback_data: `js:plan:ok:${planToken}` },
      { text: "Skip week", callback_data: `js:plan:no:${planToken}` },
    ],
  ];

  const sent = await tgSendMessage({ botToken: token, chatId }, text, buttons);
  console.log(
    sent
      ? `${LOG} sent: ${stats.sends}/${stats.cap} sends, ${stats.repliesThisWeek} replies, ${proposed.length} proposed`
      : `${LOG} send failed (non-fatal)`
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`${LOG} fatal:`, (e as Error).message);
    process.exit(1);
  });
