/**
 * Hook Scout — nightly news-to-outreach-angle triage for the job search.
 *
 *   npx tsx workers/hook-scout.ts
 *
 * Run it 30 minutes before the digest worker (e.g. 07:30 via cron). Fetches the CRM's
 * GET /api/news?tier=A feed (src/api.ts's getJobsearchNews(),
 * which already swallows a 404/unreachable CRM and returns []), then makes
 * ONE batched OpenRouter call asking, per headline: is this an actual
 * outreach trigger (funding, product launch, exec hire/departure, big
 * customer win, layoffs at the target) as opposed to noise (stock
 * commentary, opinion, listicles)? For triggers, it also asks for a
 * one-line outreach angle and a 1-5 strength score.
 *
 * Writes ~/.local/share/jobsearch-copilot/hooks.json:
 *   {"generatedAt": "<ISO>", "hooks": [{"company","title","url","angle","score"}]}
 *
 * src/digest-lib.ts's composeNewsLinesAsync() reads this
 * file (only if <20h old) and prefers it over the raw news items for the
 * digest's NEWS/HOOKS section.
 *
 * Safe-by-default: no news / CRM offline / LLM error all write an empty
 * hooks file and exit 0 — this must never crash an unattended scheduled run.
 */
import { config } from "dotenv";
config({ path: ".env.local" });

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getJobsearchNews, type JobsearchNewsItem } from "../src/api";
import { jobsearchLLM, JobsearchLLMError } from "../src/llm";
import { JOBSEARCH_STATE_DIR } from "../src/digest-lib";
import { VOICE_RULES } from "../src/voice";

const LOG = "[jobsearch-hook-scout]";
const HOOKS_FILE = join(JOBSEARCH_STATE_DIR, "hooks.json");

export interface JobsearchHookOut {
  company: string;
  title: string;
  url: string;
  angle: string;
  score: number;
}

interface LlmDecision {
  index: number;
  is_trigger: boolean;
  angle: string;
  score: number;
}

/** Defensively parses the model's {"items":[{index,is_trigger,angle,score}, ...]} reply. */
function parseDecisionsJson(text: string): LlmDecision[] | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj: { items?: unknown };
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(obj.items)) return null;

  const out: LlmDecision[] = [];
  for (const raw of obj.items as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object") continue;
    const index = typeof raw.index === "number" ? raw.index : Number(raw.index);
    if (!Number.isFinite(index)) continue;
    const is_trigger = raw.is_trigger === true;
    const angle = typeof raw.angle === "string" ? raw.angle.trim() : "";
    const rawScore = typeof raw.score === "number" ? raw.score : Number(raw.score);
    const score = Number.isFinite(rawScore) ? Math.max(1, Math.min(5, Math.round(rawScore))) : 1;
    out.push({ index, is_trigger, angle, score });
  }
  return out;
}

/**
 * Live /api/news sends `companyName`; the shared JobsearchNewsItem type now
 * declares it directly (with legacy `company` as a deprecated fallback).
 */
function newsItemCompany(it: JobsearchNewsItem): string | undefined {
  const v = it.companyName ?? it.company;
  return typeof v === "string" && v.trim() ? v : undefined;
}

function buildUserPrompt(items: JobsearchNewsItem[]): string {
  const lines = items.map((it, idx) => {
    const company = newsItemCompany(it);
    return `${idx}. ${company ? `[${company}] ` : ""}${it.title} (${it.url})`;
  });
  return `Headlines (index. [Company] Title (url)):\n${lines.join("\n")}`;
}

const SYSTEM_PROMPT = `
${VOICE_RULES}

You triage company news headlines to find outreach hooks for a job search. For EACH headline, decide:
- is_trigger: true ONLY for funding announcements, product launches, executive hires or departures, big customer wins, or layoffs at the company. false for stock/market commentary, opinion pieces, listicles, or anything that isn't a specific concrete company event.
- angle: if is_trigger is true, one line describing the outreach angle (e.g. "Congratulate X on Y, reference Z."). If is_trigger is false, use an empty string. Obey every voice rule above in the angle text — no em-dashes, no hype words, no emojis, concrete and plain.
- score: integer 1-5, how strong a hook this is for a cold LinkedIn outreach opener (5 = excellent, 1 = weak). Only meaningful when is_trigger is true; use 1 otherwise.

Respond with STRICT JSON only, no markdown fences, no commentary, matching exactly:
{"items": [{"index": <int>, "is_trigger": <bool>, "angle": "<string>", "score": <int 1-5>}]}
One object per headline, in the SAME ORDER as given, same index values as the input list.
`.trim();

async function writeHooksFile(hooks: JobsearchHookOut[]): Promise<void> {
  await mkdir(dirname(HOOKS_FILE), { recursive: true });
  const payload = JSON.stringify({ generatedAt: new Date().toISOString(), hooks }, null, 2);
  await writeFile(HOOKS_FILE, payload, "utf8");
}

async function main() {
  const items = await getJobsearchNews("A"); // already returns [] on 404/unreachable, never throws

  if (items.length === 0) {
    await writeHooksFile([]);
    console.log(`${LOG} no news items (CRM offline or /api/news empty/404) — wrote empty hooks.json`);
    process.exit(0);
  }

  let decisions: LlmDecision[];
  try {
    const result = await jobsearchLLM(SYSTEM_PROMPT, buildUserPrompt(items), {
      json: true,
      temperature: 0.3,
      maxTokens: 1500,
      timeoutMs: 30_000,
    });
    const parsed = parseDecisionsJson(result.text);
    if (!parsed) throw new JobsearchLLMError(`could not parse decisions JSON: ${result.text.slice(0, 200)}`);
    decisions = parsed;
  } catch (e) {
    console.error(`${LOG} LLM triage failed, writing empty hooks.json:`, (e as Error).message);
    await writeHooksFile([]);
    process.exit(0);
    return;
  }

  const hooks: JobsearchHookOut[] = [];
  for (const d of decisions) {
    if (!d.is_trigger) continue;
    const item = items[d.index];
    if (!item) continue;
    if (!d.angle) continue;
    hooks.push({
      company: newsItemCompany(item) ?? "Unknown",
      title: item.title,
      url: item.url,
      angle: d.angle,
      score: d.score,
    });
  }
  hooks.sort((a, b) => b.score - a.score);

  await writeHooksFile(hooks);
  console.log(`${LOG} wrote ${hooks.length} hook(s) from ${items.length} headline(s)`);
}

main().catch((e) => {
  console.error(`${LOG} fatal:`, (e as Error).message);
  process.exit(1);
});
