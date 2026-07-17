/**
 * Shared Telegram message-formatting primitives.
 *
 * Goal: one visual language across all bot messages instead of several
 * slightly-different Markdown dialects. Everything here emits HTML —
 * Telegram's richest parse mode — so we can use
 * <blockquote expandable> to collapse verbose detail (run ids, raw json,
 * long lists) behind a single tap. That is the main declutter lever.
 *
 * RULE: every dynamic/data value must be HTML-escaped before it reaches the
 * wire. The b()/i()/code()/kv()/header() helpers escape their value arguments
 * for you. If you hand-build a string, wrap data in esc() yourself.
 *
 * Section convention for card():
 *   - pass "" to force a blank-line separator between sections
 *   - pass false / null / undefined to OMIT a conditional section entirely
 *     (e.g. `icp ? kv("Titles", t) : false`)
 */

export const TG_PARSE_MODE = "HTML" as const;

/** Escape data text for HTML parse mode. Telegram honors only a small tag set. */
export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Bold. */
export function b(s: unknown): string {
  return `<b>${esc(s)}</b>`;
}

/** Italic (used for dim / secondary text). */
export function i(s: unknown): string {
  return `<i>${esc(s)}</i>`;
}

/** Inline monospace — ids, codes, anything copy-pasteable. */
export function code(s: unknown): string {
  return `<code>${esc(s)}</code>`;
}

/**
 * Card header: "🚦 <b>Title</b> · subtitle".
 * subtitle is optional and rendered dim after a middot.
 */
export function header(emoji: string, title: string, subtitle?: string): string {
  const tail = subtitle ? ` · ${esc(subtitle)}` : "";
  return `${emoji} ${b(title)}${tail}`;
}

/** Inline key/value — "<b>Label</b> value", not stacked on two lines. */
export function kv(label: string, value: unknown): string {
  return `${b(label)} ${esc(value)}`;
}

/**
 * Bulleted list with one consistent marker. Items are assumed pre-composed
 * (so callers may embed b()/esc() inside them); empty items are dropped.
 */
export function bullets(items: string[], marker = "▸"): string {
  return items.filter(Boolean).map((it) => `${marker} ${it}`).join("\n");
}

/**
 * Expandable blockquote — collapses secondary detail behind a tap on mobile.
 * `content` is emitted as-is (compose it with the helpers above, already
 * escaped). Perfect for run ids and raw proposal dumps.
 */
export function details(content: string): string {
  return `<blockquote expandable>${content}</blockquote>`;
}

/** Dim footer line, e.g. a run id: "<i>label</i> <code>value</code>". */
export function meta(label: string, value: unknown): string {
  return `${i(label)} ${code(value)}`;
}

/** Pre-formatted block (monospace, preserves whitespace) — for raw json etc. */
export function pre(content: unknown): string {
  return `<pre>${esc(content)}</pre>`;
}

/**
 * Assemble a card from sections. Strings are joined with newlines; "" yields a
 * blank-line separator; false/null/undefined sections are omitted. Runs of 3+
 * newlines collapse to 2 so accidental double-blanks never bloat the card.
 */
export function card(
  ...sections: Array<string | false | null | undefined>
): string {
  return sections
    .filter((s): s is string => typeof s === "string")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
