/**
 * Job-search digest worker — the morning push.
 *
 *   npx tsx workers/digest-worker.ts
 *
 * Run once a day (e.g. 8:00am via cron/launchd/systemd) against your local
 * job-search CRM API (http://127.0.0.1:4477 by default, see src/api.ts) to
 * push a morning digest to a DEDICATED Telegram bot/chat — env
 * TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID.
 *
 * The digest: due-today follow-ups, the weekly outbound gauge, optional NEW
 * ROLES (GET /api/jobs) and NEWS/HOOKS (GET /api/news, both degrade silently
 * if your CRM doesn't serve them), and inline "Logged nudge → <Name>"
 * buttons per due contact. Tapping those buttons is handled by the separate
 * long-running workers/bot-worker.ts poller — this script only ever sends,
 * never listens.
 *
 * Safe-by-default: CRM unreachable, or the bot not configured yet, both log
 * a note and exit 0 — this runs unattended and must never crash loud.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import {
  getJobsearchData,
  getJobsearchJobs,
  getJobsearchNews,
  JobsearchApiError,
  type JobsearchData,
} from "../src/api";
import { composeDigestV2, type InlineKeyboard } from "../src/digest-lib";

/**
 * Send via the dedicated job-search bot. HTML parse mode (matches
 * composeDigestV2's output); falls back to plain text (buttons still
 * attached) if Telegram ever rejects the markup.
 */
async function sendJobsearchTelegram(
  token: string,
  chatId: string,
  text: string,
  buttons: InlineKeyboard
): Promise<boolean> {
  async function post(parseMode: "HTML" | null): Promise<boolean> {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: buttons },
    };
    if (parseMode) body.parse_mode = parseMode;
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  }
  try {
    if (await post("HTML")) return true;
    console.error("[jobsearch-digest] HTML send rejected, retrying as plain text");
    return await post(null);
  } catch (e) {
    console.error("[jobsearch-digest] send error:", (e as Error).message);
    return false;
  }
}

async function main() {
  let data: JobsearchData;
  try {
    data = await getJobsearchData();
  } catch (e) {
    if (e instanceof JobsearchApiError) {
      console.log(`[jobsearch-digest] CRM unreachable, skipping: ${e.message}`);
      process.exit(0);
    }
    throw e;
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.log(
      "[jobsearch-digest] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — skipping. " +
        "Create a dedicated bot via @BotFather, add it to your job-search Telegram group, send it a message, " +
        "then run `npx tsx workers/find-chat-id.ts` to read the chat id back. Set both in .env.local."
    );
    process.exit(0);
  }

  // /api/news is optional on the CRM side — getJobsearchNews() already
  // swallows 404/unreachable and returns [], so this never throws.
  const newsItems = await getJobsearchNews("A");
  // Same contract for /api/jobs (daily listing scanner) — getJobsearchJobs()
  // swallows 404/unreachable and returns an empty result, never throws.
  const jobsData = await getJobsearchJobs();

  const { text, buttons } = await composeDigestV2(data, newsItems, jobsData);
  const sent = await sendJobsearchTelegram(token, chatId, text, buttons);
  console.log(
    sent
      ? `[jobsearch-digest] sent: ${data.due.length} due, ${data.weeklyOutbound}/${data.weeklyCap} outbound this week, ${newsItems.length} news items, ${jobsData.newCount} new roles`
      : "[jobsearch-digest] send failed (non-fatal)"
  );
}

main().catch((e) => {
  console.error(`[jobsearch-digest] fatal: ${(e as Error).message}`);
  process.exit(1);
});
