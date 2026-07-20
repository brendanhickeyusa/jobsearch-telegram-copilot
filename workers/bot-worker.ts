/**
 * Job-search Telegram bot worker — the listener half of the digest.
 *
 *   npx tsx workers/bot-worker.ts
 *
 * Long-running long-poll loop against your DEDICATED job-search bot
 * (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID). IMPORTANT: this bot must have NO
 * other consumer — Telegram allows only one getUpdates poller per bot, so
 * never point this at a bot token that something else already polls.
 *
 * SECURITY: every update (message or callback_query) is checked against
 * TELEGRAM_CHAT_ID before anything else runs. Anything from another
 * chat is silently ignored — never replied to, never logged with content.
 *
 * Offset persistence: ~/.local/share/jobsearch-copilot/offset.json, so a
 * restart (crash, reboot, supervisor respawn) resumes at update_id+1 instead
 * of replaying old messages/button taps.
 *
 * Command parsing is pure string logic — the only LLM calls in this file are
 * the drafter ("draft for <name>"). See composeDueReply /
 * composePipelineSummary / fuzzyMatchContacts / fuzzyMatchCompanies in
 * src/digest-lib.ts for the shared logic with the digest
 * worker; this file owns only the poll loop, command grammar, and the
 * confirm-flow state machine.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { answerCallbackQuery, type TelegramConfig } from "../src/telegram";
import {
  getJobsearchData,
  getJobsearchJobs,
  logJobsearchTouch,
  setJobsearchStatus,
  JobsearchApiError,
  type JobsearchData,
  type JobsearchContact,
  type JobsearchCompany,
} from "../src/api";
import { jobsearchLLM, JobsearchLLMError } from "../src/llm";
import {
  composeDueReply,
  composePipelineSummary,
  composeJobsSummary,
  composeDraftCard,
  fuzzyMatchContacts,
  fuzzyMatchCompanies,
  tgEditReplyMarkup,
  tgSendMessage,
  JOBSEARCH_STATE_DIR,
  type InlineKeyboard,
  type WeekPlanContact,
} from "../src/digest-lib";
import {
  VOICE_RULES,
  SENDER_CONTEXT,
  DM_MAX_WORDS,
  templateForPersona,
  stripEmDashes,
  countWords,
} from "../src/voice";
import { esc, b, i, header, card } from "../src/tg-format";

const OFFSET_FILE = join(homedir(), ".local", "share", "jobsearch-copilot", "offset.json");
// Written by workers/weekly-review.ts right before it sends the
// Sunday review — the review script and this listener are separate
// processes, so the proposed-contacts list can't just live in this file's
// in-memory `pending` map; it has to round-trip through disk instead.
const PLAN_PENDING_FILE = join(JOBSEARCH_STATE_DIR, "plan-pending.json");
const WEEKPLAN_FILE = join(JOBSEARCH_STATE_DIR, "weekplan.json");
const LOG = "[jobsearch-bot]";

// ============================================================
// Config / auth gate
// ============================================================

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
if (!token || !chatId) {
  console.error(
    `${LOG} Missing TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID in .env.local — see ` +
      "workers/find-chat-id.ts to set these up."
  );
  process.exit(1);
}
const cfg: TelegramConfig = { botToken: token, chatId };

/** Every update is gated on this before any handler runs. */
function isAllowedChat(id: number | string | undefined): boolean {
  return id != null && String(id) === chatId;
}

// ============================================================
// Offset persistence (resume without replay)
// ============================================================

async function readOffset(): Promise<number> {
  try {
    const raw = await readFile(OFFSET_FILE, "utf8");
    const parsed = JSON.parse(raw) as { offset?: number };
    return typeof parsed.offset === "number" ? parsed.offset : 0;
  } catch {
    return 0; // no file yet, or unreadable — start from the beginning
  }
}

async function writeOffset(offset: number): Promise<void> {
  await mkdir(dirname(OFFSET_FILE), { recursive: true });
  // Write to a temp file + atomic rename so a crash mid-write can't corrupt
  // the offset file into something readOffset() silently resets to 0 for.
  const tmp = `${OFFSET_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify({ offset, updatedAt: new Date().toISOString() }), "utf8");
  await rename(tmp, OFFSET_FILE);
}

// ============================================================
// Abortable getUpdates — this worker needs to shut down promptly on SIGTERM
// even mid-long-poll (up to 50s), so the poll carries its own AbortController
// plus a watchdog against silently-dead sockets.
// ============================================================

export interface RawTelegramMessage {
  message_id: number;
  text?: string;
  date: number;
  chat?: { id: number };
  from?: { id: number };
}

export interface RawCallbackQuery {
  id: string;
  from: { id: number };
  data?: string;
  message?: {
    message_id: number;
    text?: string;
    chat?: { id: number };
    reply_markup?: { inline_keyboard: InlineKeyboard };
  };
}

export interface RawTelegramUpdate {
  update_id: number;
  message?: RawTelegramMessage;
  callback_query?: RawCallbackQuery;
}

let currentController: AbortController | null = null;

async function getUpdatesAbortable(offset: number, timeoutSec: number): Promise<RawTelegramUpdate[]> {
  const params = new URLSearchParams();
  if (offset) params.set("offset", String(offset));
  params.set("timeout", String(timeoutSec));
  params.set("allowed_updates", JSON.stringify(["message", "callback_query"]));

  const controller = new AbortController();
  currentController = controller;
  // Watchdog: the server ends the long poll within timeoutSec, so a request
  // still in flight well past that means the socket died silently (sleep/wake,
  // network change). Abort it so the loop can retry instead of hanging forever.
  const watchdog = setTimeout(() => controller.abort(), (timeoutSec + 15) * 1000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?${params.toString()}`, {
      signal: controller.signal,
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`getUpdates: ${data.description ?? "unknown"}`);
    return data.result as RawTelegramUpdate[];
  } finally {
    clearTimeout(watchdog);
    currentController = null;
  }
}

// ============================================================
// Pending confirm-flow intents ("reply from X" / "applied to Y").
// In-memory only — single user, restart just drops any half-finished
// confirms, which is fine (they just re-send the text command).
// ============================================================

type PendingIntent =
  | { kind: "reply"; contactId: string | number; contactName: string; companyName: string; note: string }
  | { kind: "applied"; companyId: string | number; companyName: string }
  | {
      kind: "draft";
      contactId: string | number;
      contactName: string;
      companyName: string;
      variantA: string;
      variantB: string;
    }
  | { kind: "draftgo"; contactId: string | number };

/** plan-pending.json shape — written by jobsearch-weekly-review.ts, read here on a js:plan:* tap. */
interface PlanPendingFile {
  token: string;
  weekLabel: string;
  contacts: WeekPlanContact[];
}

const pending = new Map<string, { intent: PendingIntent; createdAt: number }>();
const PENDING_TTL_MS = 30 * 60 * 1000;

function newToken(): string {
  return Math.random().toString(36).slice(2, 10);
}

function stashPending(intent: PendingIntent): string {
  // Sweep stale entries opportunistically so this Map can't grow unbounded.
  const cutoff = Date.now() - PENDING_TTL_MS;
  for (const [k, v] of pending) {
    if (v.createdAt < cutoff) pending.delete(k);
  }
  const token_ = newToken();
  pending.set(token_, { intent, createdAt: Date.now() });
  return token_;
}

// ============================================================
// Text command handling
// ============================================================

async function reply(text: string, buttons?: InlineKeyboard): Promise<void> {
  await tgSendMessage(cfg, text, buttons);
}

const HELP_TEXT = card(
  header("🤖", "Job search bot"),
  "I understand:",
  "• <code>due</code> — today's due list",
  "• <code>pipeline</code> — status counts + week summary",
  "• <code>jobs</code> — full new-roles list, grouped by company",
  "• <code>reply from &lt;name&gt; ...</code> — log an inbound reply",
  "• <code>applied to &lt;company&gt;</code> — mark a company applied",
  "• <code>draft for &lt;name&gt;</code> — draft two DM variants for a contact",
  "",
  i("Tap the buttons on a digest to log a nudge without typing anything.")
);

/** Strip the matched contact's own name-tokens out of the remainder, leaving whatever's left as the note. */
function extractNote(remainder: string, contactName: string): string {
  const nameTokens = new Set(contactName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const words = remainder.split(/\s+/).filter(Boolean);
  const leftover = words.filter((w) => !nameTokens.has(w.toLowerCase().replace(/[^a-z0-9]/g, "")));
  return leftover.join(" ").trim();
}

async function handleDue(data: JobsearchData): Promise<void> {
  const { text, buttons } = composeDueReply(data);
  await reply(text, buttons);
}

async function handlePipeline(data: JobsearchData): Promise<void> {
  await reply(composePipelineSummary(data));
}

async function handleJobs(): Promise<void> {
  const jobsData = await getJobsearchJobs();
  await reply(composeJobsSummary(jobsData));
}

/** Builds the "which contact did you mean?" / confirm card for a reply-log intent. */
async function handleReplyMatch(data: JobsearchData, query: string, remainder: string): Promise<void> {
  const matches = fuzzyMatchContacts(data, query);
  const companyById = new Map(data.companies.map((c) => [String(c.id), c.name]));

  if (matches.length === 0) {
    await reply(`No contact matches ${b(query)} — try the exact name.`);
    return;
  }

  if (matches.length === 1) {
    const c = matches[0];
    const note = extractNote(remainder, c.name);
    const token_ = stashPending({
      kind: "reply",
      contactId: c.id,
      contactName: c.name,
      companyName: companyById.get(String(c.company_id)) ?? "unknown",
      note,
    });
    await reply(
      card(
        `Log inbound reply — ${b(c.name)} (${esc(companyById.get(String(c.company_id)) ?? "unknown")}, ${esc(c.title ?? "no title")})?`,
        note ? i(`"${note}"`) : false
      ),
      [
        [
          { text: "✅ Log it", callback_data: `js:yes:${token_}` },
          { text: "Cancel", callback_data: "js:no:none" },
        ],
      ]
    );
    return;
  }

  // Multiple ties — each candidate gets its own pending token; tapping directly logs it.
  const buttons: InlineKeyboard = matches.slice(0, 6).map((c: JobsearchContact) => {
    const note = extractNote(remainder, c.name);
    const token_ = stashPending({
      kind: "reply",
      contactId: c.id,
      contactName: c.name,
      companyName: companyById.get(String(c.company_id)) ?? "unknown",
      note,
    });
    return [{ text: `${c.name} (${companyById.get(String(c.company_id)) ?? "unknown"})`, callback_data: `js:yes:${token_}` }];
  });
  buttons.push([{ text: "Cancel", callback_data: "js:no:none" }]);
  await reply(`Multiple matches for ${b(query)} — which one?`, buttons);
}

async function handleAppliedMatch(data: JobsearchData, query: string): Promise<void> {
  const matches = fuzzyMatchCompanies(data, query);

  if (matches.length === 0) {
    await reply(`No company matches ${b(query)} — try the exact name.`);
    return;
  }

  if (matches.length === 1) {
    const c = matches[0];
    const token_ = stashPending({ kind: "applied", companyId: c.id, companyName: c.name });
    await reply(`Mark ${b(c.name)} as <b>applied</b>?`, [
      [
        { text: "✅ Log it", callback_data: `js:yes:${token_}` },
        { text: "Cancel", callback_data: "js:no:none" },
      ],
    ]);
    return;
  }

  const buttons: InlineKeyboard = matches.slice(0, 6).map((c: JobsearchCompany) => {
    const token_ = stashPending({ kind: "applied", companyId: c.id, companyName: c.name });
    return [{ text: c.name, callback_data: `js:yes:${token_}` }];
  });
  buttons.push([{ text: "Cancel", callback_data: "js:no:none" }]);
  await reply(`Multiple matches for ${b(query)} — which one?`, buttons);
}

// ============================================================
// Drafter — "draft for <name>" / "draft <name>" / "draft dm for <name>".
// One OpenRouter call -> two DM variants, guarded by the voice rules in
// src/voice.ts. See generateAndSendDraft() for the full
// flow (fuzzy match -> flag check -> LLM -> post-process -> send + buttons).
// ============================================================

interface DraftVariants {
  a: string;
  b: string;
  warnA: boolean;
  warnB: boolean;
}

/** Defensively parses the model's {"variantA": "...", "variantB": "..."} reply. */
function parseVariantsJson(text: string): { variantA: string; variantB: string } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj: { variantA?: unknown; variantB?: unknown };
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof obj.variantA !== "string" || typeof obj.variantB !== "string") return null;
  if (!obj.variantA.trim() || !obj.variantB.trim()) return null;
  return { variantA: obj.variantA, variantB: obj.variantB };
}

/** One retry, asking the model to shorten a single variant to the word cap. Returns null on any failure (best-effort only). */
async function tryShorten(text: string): Promise<string | null> {
  try {
    const system =
      `${VOICE_RULES}\n\nRewrite the message below so it is ${DM_MAX_WORDS} words or fewer. ` +
      `Preserve the hook, the link, and the meaning. Output ONLY the rewritten message, no preamble, no quotes, no markdown.`;
    const result = await jobsearchLLM(system, text, { temperature: 0.4, maxTokens: 300, timeoutMs: 30_000 });
    return stripEmDashes(result.text.trim());
  } catch {
    return null;
  }
}

function touchSummary(t: { channel?: string; message?: string } | undefined): string {
  if (!t) return "";
  const msg = (t.message ?? "").slice(0, 140);
  return msg ? ` Last sent (${t.channel ?? "unknown channel"}): "${msg}"` : "";
}

/** Builds the system/user prompt, calls the LLM once, and post-processes into two ready-to-send variants. */
async function draftVariants(contact: JobsearchContact, company: JobsearchCompany | undefined): Promise<DraftVariants> {
  const persona = templateForPersona(contact.persona);
  const touchCount = contact.touchCount ?? 0;
  const isFollowUp = touchCount > 0;
  const lastOutbound = (contact.touches ?? [])
    .slice()
    .reverse()
    .find((t) => t.direction === "outbound");

  const system = [
    SENDER_CONTEXT,
    VOICE_RULES,
    "",
    "Style example to match closely (personalize the bracketed parts and the hook, do not copy verbatim):",
    persona.label,
    persona.body,
    "",
    "Respond with STRICT JSON only, no markdown fences, no commentary, matching exactly:",
    `{"variantA": "<tighter, direct DM>", "variantB": "<warmer, hook-led DM>"}`,
  ].join("\n");

  const user = [
    `Contact: ${contact.name} — ${contact.title ?? "no title on file"} (persona: ${contact.persona ?? "unknown"})`,
    `Company: ${company?.name ?? "unknown"} — role: ${company?.role_title ?? "unknown"} — pipeline status: ${company?.status ?? "unknown"}${company?.tier ? ` — tier ${company.tier}` : ""}`,
    `LinkedIn degree: ${contact.degree ?? "unknown"}${(contact.warm_paths?.length ?? 0) > 0 ? `, warm paths: ${(contact.warm_paths ?? []).join(", ")}` : ""}`,
    contact.hook ? `Hook (you MUST use this): ${contact.hook}` : "No hook on file — use a concrete detail about the company or role instead.",
    contact.confidence ? `Research confidence: ${contact.confidence}` : "",
    isFollowUp
      ? `This is a FOLLOW-UP — ${touchCount} prior outbound touch(es) already sent, no reply yet.${touchSummary(lastOutbound)} Write copy that reads as a natural follow-up, not a repeat of the first message.`
      : "This is the FIRST touch to this contact — no prior outreach sent.",
    "Write two DM variants: variantA is tighter and more direct, variantB is warmer and leads with the hook. Both must obey every hard constraint above.",
  ]
    .filter(Boolean)
    .join("\n");

  const result = await jobsearchLLM(system, user, { json: true, temperature: 0.8, maxTokens: 700, timeoutMs: 30_000 });
  const parsed = parseVariantsJson(result.text);
  if (!parsed) throw new JobsearchLLMError(`could not parse variant JSON from model reply: ${result.text.slice(0, 160)}`);

  let a = stripEmDashes(parsed.variantA);
  let b2 = stripEmDashes(parsed.variantB);
  let warnA = false;
  let warnB = false;

  if (countWords(a) > DM_MAX_WORDS) {
    const shortened = await tryShorten(a);
    if (shortened && countWords(shortened) <= DM_MAX_WORDS) a = shortened;
    else warnA = true;
  }
  if (countWords(b2) > DM_MAX_WORDS) {
    const shortened = await tryShorten(b2);
    if (shortened && countWords(shortened) <= DM_MAX_WORDS) b2 = shortened;
    else warnB = true;
  }

  return { a, b: b2, warnA, warnB };
}

/** Runs the draft flow for one already-resolved contact: flag check -> LLM -> stash pending -> send card + buttons. */
async function generateAndSendDraft(data: JobsearchData, contact: JobsearchContact): Promise<void> {
  const flag = contact.flag ? String(contact.flag).trim() : "";
  if (flag) {
    await reply(`Refusing to draft for ${b(contact.name)} — ${esc(flag)}`);
    return;
  }

  // String-normalized compare — ids are typed string | number and a live
  // string/number mismatch would otherwise silently yield "unknown" company.
  const company = data.companies.find((c) => String(c.id) === String(contact.company_id));
  let variants: DraftVariants;
  try {
    variants = await draftVariants(contact, company);
  } catch (e) {
    if (e instanceof JobsearchLLMError) {
      console.error(`${LOG} draft LLM failed:`, e.message);
      await reply(`Couldn't draft right now (LLM error) — try again shortly.`);
      return;
    }
    throw e;
  }

  const touchNumber = (contact.touchCount ?? 0) + 1;
  const token_ = stashPending({
    kind: "draft",
    contactId: contact.id,
    contactName: contact.name,
    companyName: company?.name ?? "unknown",
    variantA: variants.a,
    variantB: variants.b,
  });

  const text = composeDraftCard({
    name: contact.name,
    company: company?.name ?? "unknown",
    touchNumber,
    variantA: variants.a,
    variantB: variants.b,
    warnA: variants.warnA,
    warnB: variants.warnB,
  });

  await reply(text, [
    [{ text: "Logged: sent A", callback_data: `js:draft:a:${token_}` }],
    [{ text: "Logged: sent B", callback_data: `js:draft:b:${token_}` }],
    [{ text: "Discard", callback_data: `js:no:${token_}` }],
  ]);
}

/** Fuzzy-match -> either draft immediately (single match) or offer candidate buttons (ambiguous), mirroring handleReplyMatch. */
async function handleDraftMatch(data: JobsearchData, query: string): Promise<void> {
  const matches = fuzzyMatchContacts(data, query);
  if (matches.length === 0) {
    await reply(`No contact matches ${b(query)} — try the exact name.`);
    return;
  }
  if (matches.length === 1) {
    await generateAndSendDraft(data, matches[0]);
    return;
  }

  const companyById = new Map(data.companies.map((c) => [String(c.id), c.name]));
  const buttons: InlineKeyboard = matches.slice(0, 6).map((c: JobsearchContact) => {
    const token_ = stashPending({ kind: "draftgo", contactId: c.id });
    return [{ text: `${c.name} (${companyById.get(String(c.company_id)) ?? "unknown"})`, callback_data: `js:draftgo:${token_}` }];
  });
  buttons.push([{ text: "Cancel", callback_data: "js:no:none" }]);
  await reply(`Multiple matches for ${b(query)} — which one?`, buttons);
}

const REPLY_FROM_RE = /^(?:got a )?reply from\s+(.+)$/i;
const REPLIED_RE = /^(.+?)\s+replied\b(.*)$/i;
const APPLIED_RE = /^\/?applied to\s+(.+)$/i;
const DRAFT_RE = /^\/?draft(?:\s+dm)?\s+(?:for\s+)?(.+)$/i;

async function handleText(rawText: string): Promise<void> {
  const text = rawText.trim();
  if (!text) return;
  const lower = text.toLowerCase();

  if (lower === "/due" || lower === "due") {
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handleDue(data);
    });
    return;
  }
  if (lower === "/pipeline" || lower === "pipeline") {
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handlePipeline(data);
    });
    return;
  }
  if (lower === "/jobs" || lower === "jobs") {
    await withCrm(async () => {
      await handleJobs();
    });
    return;
  }

  let m = text.match(REPLY_FROM_RE);
  if (m) {
    const remainder = m[1].trim();
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handleReplyMatch(data, remainder, remainder);
    });
    return;
  }
  m = text.match(REPLIED_RE);
  if (m) {
    const namePart = m[1].trim();
    const restPart = m[2].trim().replace(/^saying\b/i, "").trim();
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handleReplyMatch(data, namePart, restPart);
    });
    return;
  }
  m = text.match(APPLIED_RE);
  if (m) {
    const companyQuery = m[1].trim();
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handleAppliedMatch(data, companyQuery);
    });
    return;
  }
  m = text.match(DRAFT_RE);
  if (m) {
    const nameQuery = m[1].trim();
    await withCrm(async () => {
      const data = await getJobsearchData();
      await handleDraftMatch(data, nameQuery);
    });
    return;
  }

  await reply(HELP_TEXT);
}

/** Wraps a CRM-touching handler so "CRM offline" is a normal reply, never an unhandled rejection. */
async function withCrm(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof JobsearchApiError) {
      await reply("CRM offline — is the Mac awake?");
      return;
    }
    console.error(`${LOG} handler error:`, (e as Error).message);
    await reply(`Something broke: ${esc((e as Error).message.slice(0, 160))}`);
  }
}

// ============================================================
// Callback (button tap) handling
// ============================================================

async function handleCallback(cb: RawCallbackQuery): Promise<void> {
  const data = cb.data ?? "";

  if (data === "js:ack") {
    await answerCallbackQuery(cfg, cb.id, "👍");
    return;
  }

  if (data.startsWith("js:nudge:")) {
    const contactId = data.slice("js:nudge:".length);
    try {
      await logJobsearchTouch({
        contactId,
        channel: "linkedin_message",
        direction: "outbound",
        message: "Nudge (logged via Telegram)",
      });
      await answerCallbackQuery(cfg, cb.id, "Logged ✅");
      await markButtonDone(cb, data);
    } catch (e) {
      if (e instanceof JobsearchApiError) {
        await answerCallbackQuery(cfg, cb.id, "CRM offline — is the Mac awake?");
      } else {
        console.error(`${LOG} nudge log failed:`, (e as Error).message);
        await answerCallbackQuery(cfg, cb.id, "Failed to log — check the logs");
      }
    }
    return;
  }

  if (data.startsWith("js:yes:") || data.startsWith("js:no:")) {
    const isYes = data.startsWith("js:yes:");
    const token_ = data.slice(isYes ? "js:yes:".length : "js:no:".length);
    const entry = pending.get(token_);
    pending.delete(token_);

    if (!isYes) {
      await answerCallbackQuery(cfg, cb.id, "Cancelled");
      return;
    }
    if (!entry) {
      await answerCallbackQuery(cfg, cb.id, "That confirm expired — try again");
      return;
    }

    const { intent } = entry;
    try {
      if (intent.kind === "reply") {
        await logJobsearchTouch({
          contactId: intent.contactId,
          channel: "linkedin_message",
          direction: "inbound",
          message: intent.note || "(reply logged via Telegram)",
        });
        await answerCallbackQuery(cfg, cb.id, "Logged ✅");
        await reply(`Logged. ${b(intent.contactName)} is off the due list.`);
      } else if (intent.kind === "applied") {
        await setJobsearchStatus(intent.companyId, "applied");
        await answerCallbackQuery(cfg, cb.id, "Logged ✅");
        await reply(`Status: ${b(intent.companyName)} → applied ✅`);
      } else {
        // "draft"/"draftgo" pending intents are resolved by their own
        // js:draft:*/js:draftgo:* callbacks below, never by generic js:yes: —
        // this branch only exists so the switch is exhaustive for TS.
        await answerCallbackQuery(cfg, cb.id, "Unexpected confirm — try again");
      }
    } catch (e) {
      if (e instanceof JobsearchApiError) {
        await answerCallbackQuery(cfg, cb.id, "CRM offline — is the Mac awake?");
      } else {
        console.error(`${LOG} confirm action failed:`, (e as Error).message);
        await answerCallbackQuery(cfg, cb.id, "Failed — check the logs");
      }
    }
    return;
  }

  if (data.startsWith("js:draftgo:")) {
    const token_ = data.slice("js:draftgo:".length);
    const entry = pending.get(token_);
    pending.delete(token_);
    if (!entry || entry.intent.kind !== "draftgo") {
      await answerCallbackQuery(cfg, cb.id, "That pick expired — try again");
      return;
    }
    const contactId = entry.intent.contactId;
    await answerCallbackQuery(cfg, cb.id, "Drafting…");
    await withCrm(async () => {
      const freshData = await getJobsearchData();
      const contact = freshData.contacts.find((c) => String(c.id) === String(contactId));
      if (!contact) {
        await reply("That contact no longer exists in the CRM.");
        return;
      }
      await generateAndSendDraft(freshData, contact);
    });
    return;
  }

  if (data.startsWith("js:draft:a:") || data.startsWith("js:draft:b:")) {
    const isA = data.startsWith("js:draft:a:");
    const token_ = data.slice(isA ? "js:draft:a:".length : "js:draft:b:".length);
    const entry = pending.get(token_);
    pending.delete(token_);
    if (!entry || entry.intent.kind !== "draft") {
      await answerCallbackQuery(cfg, cb.id, "That draft expired — try again");
      return;
    }
    const intent = entry.intent;
    const message = isA ? intent.variantA : intent.variantB;
    try {
      await logJobsearchTouch({
        contactId: intent.contactId,
        channel: "linkedin_message",
        direction: "outbound",
        message,
      });
      await answerCallbackQuery(cfg, cb.id, "Logged ✅");
      await reply(`Logged. Sent variant ${isA ? "A" : "B"} to ${b(intent.contactName)} (${esc(intent.companyName)}).`);
    } catch (e) {
      if (e instanceof JobsearchApiError) {
        await answerCallbackQuery(cfg, cb.id, "CRM offline — is the Mac awake?");
      } else {
        console.error(`${LOG} draft log failed:`, (e as Error).message);
        await answerCallbackQuery(cfg, cb.id, "Failed to log — check the logs");
      }
    }
    return;
  }

  if (data.startsWith("js:plan:ok:") || data.startsWith("js:plan:no:")) {
    const isOk = data.startsWith("js:plan:ok:");
    const token_ = data.slice(isOk ? "js:plan:ok:".length : "js:plan:no:".length);
    const planPending = await readPlanPending();
    if (!planPending || planPending.token !== token_) {
      await answerCallbackQuery(cfg, cb.id, "That plan expired — run the weekly review again");
      return;
    }
    if (!isOk) {
      await answerCallbackQuery(cfg, cb.id, "Skipped");
      await reply("Skipped this week's plan.");
      return;
    }
    try {
      await writeWeekPlanFile(planPending.contacts);
      // One-shot: consume the pending file so a stray duplicate "Lock" tap
      // later can't rewrite lockedAt and reset the week's progress baseline.
      await rm(PLAN_PENDING_FILE, { force: true }).catch(() => {});
      await answerCallbackQuery(cfg, cb.id, "Locked ✅");
      await reply("Locked.");
    } catch (e) {
      console.error(`${LOG} weekplan write failed:`, (e as Error).message);
      await answerCallbackQuery(cfg, cb.id, "Failed to lock — check the logs");
    }
    return;
  }

  // Unknown callback shape — ack quietly so Telegram doesn't show a spinner forever.
  await answerCallbackQuery(cfg, cb.id, "");
}

/** Reads plan-pending.json (written by jobsearch-weekly-review.ts); null if missing/corrupt. */
async function readPlanPending(): Promise<PlanPendingFile | null> {
  try {
    const raw = await readFile(PLAN_PENDING_FILE, "utf8");
    const parsed = JSON.parse(raw) as PlanPendingFile;
    if (!parsed.token || !Array.isArray(parsed.contacts)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Same tmp-write-then-atomic-rename pattern as writeOffset() — locks in the proposed contact list as the active week plan. */
async function writeWeekPlanFile(contacts: WeekPlanContact[]): Promise<void> {
  const payload = JSON.stringify({ lockedAt: new Date().toISOString(), contacts });
  await mkdir(dirname(WEEKPLAN_FILE), { recursive: true });
  const tmp = `${WEEKPLAN_FILE}.tmp`;
  await writeFile(tmp, payload, "utf8");
  await rename(tmp, WEEKPLAN_FILE);
}

/** Replace the tapped nudge button with a done-marker, leaving the rest of the keyboard/text untouched. */
async function markButtonDone(cb: RawCallbackQuery, tappedData: string): Promise<void> {
  const kb = cb.message?.reply_markup?.inline_keyboard;
  const messageId = cb.message?.message_id;
  if (!kb || !messageId) return;
  const updated: InlineKeyboard = kb.map((row) =>
    row.map((btn) =>
      btn.callback_data === tappedData ? { text: `✓ done`, callback_data: "js:ack" } : btn
    )
  );
  try {
    await tgEditReplyMarkup(cfg, messageId, updated);
  } catch (e) {
    // Non-fatal — the touch is already logged, this is cosmetic.
    console.error(`${LOG} markButtonDone failed:`, (e as Error).message);
  }
}

// ============================================================
// Main poll loop
// ============================================================

let shuttingDown = false;

async function processUpdates(): Promise<number | null> {
  const offset = await readOffset();
  const updates = await getUpdatesAbortable(offset + 1, 50);
  if (updates.length === 0) return null;

  for (const u of updates) {
    try {
      if (u.message) {
        const fromChat = u.message.chat?.id ?? u.message.from?.id;
        if (!isAllowedChat(fromChat)) continue; // silently ignore — not our chat
        if (u.message.text) await handleText(u.message.text);
      } else if (u.callback_query) {
        const fromChat = u.callback_query.message?.chat?.id ?? u.callback_query.from.id;
        if (!isAllowedChat(fromChat)) continue; // silently ignore — not our chat
        await handleCallback(u.callback_query);
      }
    } catch (e) {
      console.error(`${LOG} update ${u.update_id} failed:`, (e as Error).message);
    }
  }

  const maxId = Math.max(...updates.map((u) => u.update_id));
  await writeOffset(maxId);
  return maxId;
}

async function main() {
  console.log(`${LOG} starting, long-polling the dedicated bot (chat ${chatId})`);
  console.log(`${LOG} polling`);
  while (!shuttingDown) {
    try {
      await processUpdates();
    } catch (e) {
      if (shuttingDown) break; // SIGTERM mid-poll (shutdown() aborted the fetch) — exit quietly
      const name = (e as { name?: string }).name;
      if (name === "AbortError") {
        // Watchdog abort — stalled long poll (network drop / sleep-wake), not a shutdown. Retry.
        console.error(`${LOG} long poll stalled past watchdog, retrying`);
        continue;
      }
      console.error(`${LOG} loop error:`, (e as Error).message);
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }
  console.log(`${LOG} stopped`);
}

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${LOG} ${signal} received, shutting down...`);
  currentController?.abort();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`${LOG} fatal:`, (e as Error).message);
    process.exit(1);
  });
