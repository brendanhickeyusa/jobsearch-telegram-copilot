/**
 * Voice helpers for the Drafter (workers/bot-worker.ts's "draft for <name>"
 * command) — pure string transforms plus re-exports of the user-editable
 * constants in ../voice.config.ts.
 *
 * ✏️ Do NOT put personal content here — edit ../voice.config.ts instead.
 * Kept dependency-light on purpose (no fs, no network).
 */

import {
  AI_TELL_WORDS,
  TEMPLATE_A_HIRING_MANAGER,
  TEMPLATE_B_RECRUITER,
  TEMPLATE_C_PEER,
} from "../voice.config";

export {
  HOOK_URL,
  DM_MAX_WORDS,
  CONNECTION_NOTE_MAX_CHARS,
  SENDER_CONTEXT,
  AI_TELL_WORDS,
  VOICE_RULES,
  TEMPLATE_A_HIRING_MANAGER,
  TEMPLATE_B_RECRUITER,
  TEMPLATE_C_PEER,
  TEMPLATE_D_CONNECTION_NOTE,
  PERSONALIZATION_RULE,
  EXCLUDED_COMPANY_NAMES,
} from "../voice.config";

export interface PersonaTemplate {
  label: string;
  body: string;
}

/** Closest-matching style template for a contact's persona; hiring_manager/exec/unknown fall back to Template A. */
export function templateForPersona(persona: string | null | undefined): PersonaTemplate {
  switch (persona) {
    case "recruiter":
      return { label: "Template B — Recruiter", body: TEMPLATE_B_RECRUITER };
    case "peer":
      return { label: "Template C — Peer", body: TEMPLATE_C_PEER };
    default:
      return { label: "Template A — Hiring manager", body: TEMPLATE_A_HIRING_MANAGER };
  }
}

/**
 * Post-process guard: rewrites any em/en dash out of a string instead of
 * just stripping it (a bare strip reads as broken punctuation). A dash
 * followed by a word becomes a period + capitalized word (clause break); any
 * other stray dash becomes a comma. Never leaves a — or – in the output.
 */
export function stripEmDashes(text: string): string {
  let result = text.replace(/\s*[—–]\s*(\w)/g, (_m, nextChar: string) => `. ${nextChar.toUpperCase()}`);
  result = result.replace(/[—–]/g, ",");
  result = result.replace(/\.\s*\./g, ".").replace(/,\s*,/g, ",");
  return result.trim();
}

/** Word count using the same whitespace-split rule the DM word cap is judged against. */
export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * First AI-tell word found (case-insensitive, whole-word match), or null if
 * clean. Word boundaries matter: a bare substring check flags "phoned" for
 * "honed" — match real words only.
 */
export function findAiTellWord(text: string): string | null {
  for (const w of AI_TELL_WORDS) {
    const re = new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
    if (re.test(text)) return w;
  }
  return null;
}
