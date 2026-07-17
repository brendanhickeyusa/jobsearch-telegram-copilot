/**
 * Thin OpenRouter chat-completion wrapper dedicated to the job-search track.
 *
 * Mirrors the conventions already used elsewhere in this repo for talking to
 * OpenRouter (src/lib/llm.ts, src/lib/visual-qa.ts, src/lib/openrouter-embed.ts):
 * same OPENROUTER_API_KEY env var, same
 * https://openrouter.ai/api/v1/chat/completions endpoint + HTTP-Referer/
 * X-Title headers, same AbortController-based timeout, same "throw a typed
 * error on hard failure, let the caller decide how to degrade" contract that
 * JobsearchApiError uses in src/api.ts.
 *
 * Deliberately NOT routed through src/lib/llm.ts's tiered `llm.cheap()` — that
 * module logs every call to the `llm_calls` Supabase table for cross-campaign
 * cost rollups, which is the wrong shape for a personal, single-user
 * job-search side-track. Kept dependency-light (no Supabase import) so this
 * whole track can run standalone even if the main app's DB isn't reachable.
 *
 * Model: the same cheap chat model already used elsewhere in this repo
 * (src/lib/llm.ts's MODELS.cheap = "google/gemini-2.5-flash"). Override via
 * LLM_MODEL if you ever want to point this at something else.
 */

const MODEL = process.env.LLM_MODEL ?? "google/gemini-2.5-flash";
const DEFAULT_TIMEOUT_MS = 30_000;

export class JobsearchLLMError extends Error {
  constructor(detail: string) {
    super(`jobsearch-llm -> ${detail}`);
    this.name = "JobsearchLLMError";
  }
}

export interface JobsearchLLMOpts {
  temperature?: number;
  maxTokens?: number;
  /** Request OpenRouter's JSON response_format (most providers honor this). */
  json?: boolean;
  timeoutMs?: number;
  /** Explicit model slug override — logged nowhere, use sparingly. */
  modelOverride?: string;
}

export interface JobsearchLLMResult {
  text: string;
  model: string;
}

/**
 * One chat-completion call: system + user -> text. Throws JobsearchLLMError
 * on any failure (missing key, network error, timeout, non-2xx, unparseable
 * body, empty completion). Callers MUST catch this and degrade gracefully —
 * a Telegram bot handler should reply with a clear "couldn't draft right
 * now" message, never crash the poller; a nightly script should log and
 * write an empty/fallback output file, never throw uncaught.
 */
export async function jobsearchLLM(
  system: string,
  user: string,
  opts: JobsearchLLMOpts = {}
): Promise<JobsearchLLMResult> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new JobsearchLLMError("missing OPENROUTER_API_KEY");

  const model = opts.modelOverride ?? MODEL;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const body: Record<string, unknown> = {
    model,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 700,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  };
  if (opts.json) body.response_format = { type: "json_object" };

  // The timer must stay armed until the BODY is fully read, not just until
  // headers arrive — clearing it right after fetch() would leave res.json()
  // free to hang past the timeout on a stalled connection.
  try {
    let res: Response;
    try {
      res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://github.com/mohit-nontechnical/jobsearch-telegram-copilot",
          "X-Title": "Jobsearch Telegram Copilot",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = (e as Error).name === "AbortError";
      throw new JobsearchLLMError(aborted ? `timeout after ${timeoutMs}ms` : (e as Error).message);
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new JobsearchLLMError(`OpenRouter ${res.status}: ${errText.slice(0, 300)}`);
    }

    let data: { choices?: { message?: { content?: string } }[] };
    try {
      data = await res.json();
    } catch (e) {
      const aborted = (e as Error).name === "AbortError";
      throw new JobsearchLLMError(
        aborted ? `timeout after ${timeoutMs}ms (mid-body)` : `bad json response: ${(e as Error).message}`
      );
    }

    const text = data.choices?.[0]?.message?.content ?? "";
    if (!text.trim()) throw new JobsearchLLMError("empty completion");

    return { text, model };
  } finally {
    clearTimeout(timer);
  }
}
