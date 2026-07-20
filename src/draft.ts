/**
 * DM drafter — one OpenRouter call -> two ready-to-send variants, guarded by
 * the voice rules in src/voice.ts.
 *
 * Extracted from workers/bot-worker.ts so both the Telegram bot ("draft for
 * <name>") and the CRM dashboard (POST /api/draft, see crm/server.ts) share
 * one implementation instead of drifting into two copies. Callers own how
 * they surface a DraftRefusedError / JobsearchLLMError — a Telegram handler
 * replies with a chat message, an HTTP handler returns a 403/502 — this
 * module only produces the variants (or throws).
 */

import type { JobsearchContact, JobsearchCompany } from "./api";
import { jobsearchLLM, JobsearchLLMError } from "./llm";
import { VOICE_RULES, SENDER_CONTEXT, DM_MAX_WORDS, templateForPersona, stripEmDashes, countWords } from "./voice";

export interface DraftVariants {
  a: string;
  b: string;
  warnA: boolean;
  warnB: boolean;
}

/** Thrown by draftVariants() when the contact has a blocking `flag` set (e.g. "do not contact"). */
export class DraftRefusedError extends Error {
  constructor(public readonly flag: string) {
    super(`refusing to draft — ${flag}`);
    this.name = "DraftRefusedError";
  }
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

/**
 * Builds the system/user prompt, calls the LLM once, and post-processes into
 * two ready-to-send variants. Throws DraftRefusedError first if the contact
 * has a blocking `flag` set — callers must not call this expecting the LLM
 * to run unconditionally.
 */
export async function draftVariants(
  contact: JobsearchContact,
  company: JobsearchCompany | undefined
): Promise<DraftVariants> {
  const flag = contact.flag ? String(contact.flag).trim() : "";
  if (flag) throw new DraftRefusedError(flag);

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
