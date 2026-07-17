/**
 * One-shot helper: prints the chat ids this bot has seen via getUpdates.
 *
 * Usage: after creating the dedicated job-search bot with @BotFather and
 * setting TELEGRAM_BOT_TOKEN in .env.local, add the bot to your
 * job-search Telegram group (or DM it), send any message ("hi"), then run:
 *
 *   npx tsx workers/find-chat-id.ts
 *
 *  * NOTE: stop the bot worker before running this — two getUpdates consumers
 * on one bot token will 409-conflict.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

async function main() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error(
      "[jobsearch-find-chat-id] TELEGRAM_BOT_TOKEN not set in .env.local — create a bot via " +
        "@BotFather first, then set the token and re-run."
    );
    process.exit(1);
  }

  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
  if (!res.ok) {
    console.error(`[jobsearch-find-chat-id] Telegram API error: ${res.status} ${await res.text().catch(() => "")}`);
    process.exit(1);
  }

  type ChatShape = { id: number; type: string; title?: string; username?: string; first_name?: string };
  const body = (await res.json()) as {
    ok: boolean;
    result?: Array<{
      message?: { chat?: ChatShape };
      channel_post?: { chat?: ChatShape };
    }>;
  };

  if (!body.ok) {
    console.error("[jobsearch-find-chat-id] Telegram responded ok:false —", JSON.stringify(body));
    process.exit(1);
  }

  const updates = body.result ?? [];
  if (updates.length === 0) {
    console.log(
      "[jobsearch-find-chat-id] No updates yet. Add the bot to your job-search group (or DM it) and send a " +
        "message, then re-run this."
    );
    return;
  }

  const seen = new Map<number, { type: string; label: string }>();
  for (const u of updates) {
    const chat = u.message?.chat ?? u.channel_post?.chat;
    if (!chat) continue;
    const label = chat.title ?? chat.username ?? chat.first_name ?? "(unnamed)";
    seen.set(chat.id, { type: chat.type, label });
  }

  console.log("[jobsearch-find-chat-id] chat ids seen:");
  for (const [id, { type, label }] of seen) {
    console.log(`  ${id}  (${type})  ${label}`);
  }
  console.log("\nSet TELEGRAM_CHAT_ID to the id for your job-search group in .env.local.");
}

main().catch((e) => {
  console.error(`[jobsearch-find-chat-id] fatal: ${(e as Error).message}`);
  process.exit(1);
});
