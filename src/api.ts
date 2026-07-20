/**
 * Job-search CRM client — thin HTTP client for the local job-search CRM API
 * (a separate service you run yourself — see "CRM API contract" in the README).
 *
 * Base URL: CRM_API_URL env override first, falling back to the default
 * local port. Short timeout (3s) because this only ever runs against a
 * same-machine service — a hang here should fail fast, not stall a Telegram
 * turn or a scheduled worker.
 *
 * No framework imports here — callers own how they react to
 * JobsearchApiError (the digest worker logs + exits 0, the bot replies
 * "CRM offline").
 */

const TIMEOUT_MS = 3_000;

function baseUrl(): string {
  return process.env.CRM_API_URL ?? "http://127.0.0.1:4477";
}

export class JobsearchApiError extends Error {
  constructor(
    public readonly endpoint: string,
    detail: string,
  ) {
    super(`jobsearch-api ${endpoint} -> ${detail}`);
    this.name = "JobsearchApiError";
  }
}

// ---------- shapes (mirror the CRM's /api/data response) ----------

export type JobsearchCompany = {
  id: string | number;
  name: string;
  tier: string | null;
  track: string | null;
  role_title: string | null;
  status: string | null;
  [k: string]: unknown;
};

export type JobsearchTouchRecord = {
  channel?: string;
  direction?: "inbound" | "outbound";
  message?: string;
  at?: string;
  [k: string]: unknown;
};

export type JobsearchContact = {
  id: string | number;
  company_id: string | number;
  name: string;
  title: string | null;
  persona: string | null;
  degree: string | null;
  connection_status: string | null;
  /** Verified against the live CRM response — camelCase, not snake_case. */
  lastDirection?: "inbound" | "outbound" | null;
  lastTouchAt?: string | null;
  touchCount?: number;
  touches?: JobsearchTouchRecord[];
  /** Mutual-connection paths (LinkedIn-style); only .length is relied on today. */
  warm_paths?: unknown[] | null;
  [k: string]: unknown;
};

export type JobsearchDueRow = {
  contact_id: string | number;
  contact_name: string;
  company_name: string;
  outbound_count: number;
  last_outbound_at: string | null;
  days_since_last_outbound: number | null;
};

export type JobsearchData = {
  companies: JobsearchCompany[];
  contacts: JobsearchContact[];
  due: JobsearchDueRow[];
  weeklyOutbound: number;
  weeklyCap: number;
};

export type JobsearchTouch = {
  contactId: string | number;
  channel: string;
  direction: "inbound" | "outbound";
  message?: string;
};

/** GET /api/news?tier=A response item — see the CRM API contract in the README.
 * Live endpoint sends `companyName` (+ `companyId`), confirmed via curl 2026-07-17.
 * `company` is kept as a legacy/defensive fallback only — do not rely on it. */
export type JobsearchNewsItem = {
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  companyName?: string;
  companyId?: string | number;
  /** @deprecated live API sends `companyName`; kept for defensive reads only. */
  company?: string;
  [k: string]: unknown;
};

export type JobsearchStatusValue =
  | "researching"
  | "targeted"
  | "applied"
  | "interviewing"
  | "offer"
  | "rejected"
  | "parked";

/** GET /api/jobs listing row — see the CRM API contract in the README. */
export type JobsearchJobListing = {
  id: string | number;
  company_id?: string | number | null;
  company_name: string;
  title: string;
  url: string;
  location?: string | null;
  /** e.g. "talent_pool", "location_unclear" — see crm/jobs-scan.ts + crm/location-policy.ts. */
  tags?: string[];
  comp_text?: string | null;
  source?: "ashby" | "greenhouse" | "lever" | "manual" | null;
  track_match?: "ai_ops" | "sales" | "none" | null;
  score?: number;
  status: "new" | "seen" | "tracked" | "closed" | "dismissed";
  first_seen_at?: string;
  last_seen_at?: string;
  closed_at?: string | null;
  [k: string]: unknown;
};

/** GET /api/jobs response — see the CRM API contract in the README. */
export type JobsearchJobsData = {
  listings: JobsearchJobListing[];
  newCount: number;
  closedRecently: number;
  criteria?: unknown;
};

async function getJson<T>(endpoint: string): Promise<T> {
  const url = `${baseUrl()}${endpoint}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new JobsearchApiError(endpoint, `unreachable (${(e as Error).message})`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "<unreadable>");
    throw new JobsearchApiError(endpoint, `${res.status}: ${detail}`);
  }
  try {
    return (await res.json()) as T;
  } catch (e) {
    throw new JobsearchApiError(endpoint, `bad json (${(e as Error).message})`);
  }
}

async function postJson<T>(endpoint: string, body: unknown): Promise<T> {
  const url = `${baseUrl()}${endpoint}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new JobsearchApiError(endpoint, `unreachable (${(e as Error).message})`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "<unreadable>");
    throw new JobsearchApiError(endpoint, `${res.status}: ${detail}`);
  }
  try {
    return (await res.json()) as T;
  } catch {
    // /api/touch may reply 200 with no body — treat that as success.
    return {} as T;
  }
}

/** GET /api/data — companies, contacts, due follow-ups, weekly outbound gauge. */
export function getJobsearchData(): Promise<JobsearchData> {
  return getJson<JobsearchData>("/api/data");
}

/** POST /api/touch — log an outbound/inbound contact touch. */
export function logJobsearchTouch(touch: JobsearchTouch): Promise<void> {
  return postJson<void>("/api/touch", {
    contactId: touch.contactId,
    channel: touch.channel,
    direction: touch.direction,
    message: touch.message,
  });
}

/** POST /api/status — change a company's pipeline status. */
export function setJobsearchStatus(companyId: string | number, status: JobsearchStatusValue): Promise<void> {
  return postJson<void>("/api/status", { companyId, status });
}

/**
 * GET /api/news?tier=A — best-effort news/hooks feed. Your CRM may not
 * serve this endpoint (404) or may simply
 * be offline. Callers (digest v2, the bot's /due) want a silent, empty
 * result in either case — NOT a thrown error — so the section just gets
 * omitted rather than the whole turn failing. Unlike getJobsearchData()/
 * logJobsearchTouch(), this one swallows JobsearchApiError itself.
 */
export async function getJobsearchNews(tier = "A"): Promise<JobsearchNewsItem[]> {
  try {
    const res = await getJson<{ items: JobsearchNewsItem[] }>(`/api/news?tier=${encodeURIComponent(tier)}`);
    return res.items ?? [];
  } catch (e) {
    console.log(`[jobsearch-api] /api/news unavailable, skipping: ${(e as Error).message}`);
    return [];
  }
}

/**
 * GET /api/jobs — daily-scanned job listings (optional CRM endpoint).
 * Same "never throw" contract as getJobsearchNews(): this endpoint may not
 * exist yet on an older CRM instance (404) or the CRM may be offline, so
 * callers get a silent, empty result rather than a thrown error.
 */
export async function getJobsearchJobs(): Promise<JobsearchJobsData> {
  try {
    return await getJson<JobsearchJobsData>("/api/jobs");
  } catch (e) {
    console.log(`[jobsearch-api] /api/jobs unavailable, skipping: ${(e as Error).message}`);
    return { listings: [], newCount: 0, closedRecently: 0 };
  }
}
