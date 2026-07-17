/**
 * Minimal Telegram Bot API helpers shared by the workers.
 *
 * Deliberately tiny — sendMessage/editMessageReplyMarkup live in
 * src/digest-lib.ts next to the composers that produce their payloads; this
 * module holds only the config shape and the one call that doesn't fit there.
 */

const BASE = "https://api.telegram.org";

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

/** Ack a callback_query (button tap) with an optional toast message. */
export async function answerCallbackQuery(cfg: TelegramConfig, callbackQueryId: string, text?: string): Promise<void> {
  const res = await fetch(`${BASE}/bot${cfg.botToken}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, ...(text ? { text } : {}) }),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) throw new Error(`Telegram answerCallbackQuery: ${data.description ?? "unknown"}`);
}
