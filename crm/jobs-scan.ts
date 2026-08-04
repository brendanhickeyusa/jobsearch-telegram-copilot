/**
 * Jobs scanner — polls public job boards (Greenhouse / Lever / Ashby) for
 * every company in crm/data.json that has a `careers` config, matches titles
 * against `settings.roleKeywords`, and updates the stored listings that
 * GET /api/jobs serves (which the digest shows as NEW ROLES).
 *
 *   npm run jobs-scan        (schedule daily, e.g. before the morning digest)
 *
 * Listing lifecycle: first seen → "new" (shown in the digest), stays until
 * you change it; disappeared from the board → "closed". Statuses "seen" /
 * "tracked" / "dismissed" are yours to set by editing data.json.
 *
 * All three providers have public, keyless JSON endpoints:
 *   greenhouse: https://boards-api.greenhouse.io/v1/boards/<slug>/jobs
 *   lever:      https://api.lever.co/v0/postings/<slug>?mode=json
 *   ashby:      https://api.ashbyhq.com/posting-api/job-board/<slug>
 *
 * Safe-by-default: a provider fetch failing skips that company (existing
 * listings are NOT closed on a failed fetch — no false "closed" churn from
 * a flaky network) and the scan always exits 0.
 */

import { loadData, saveData, type Company, type CrmData, type JobListing } from "./store";
import { classifyLocation, hasLocationPolicy } from "./location-policy";

const LOG = "[jobs-scan]";
const TIMEOUT_MS = 10_000;

/** Evergreen "keep your resume on file" postings, not a live req — see README. */
const TALENT_POOL_RE = /talent\s*pool|talent\s*community|talent\s*network/i;

interface BoardJob {
  externalId: string;
  title: string;
  url: string;
  location: string | null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return (await res.json()) as T;
}

async function fetchBoard(company: Company): Promise<BoardJob[]> {
  const careers = company.careers;
  if (!careers) return [];
  const slug = encodeURIComponent(careers.slug);

  if (careers.provider === "greenhouse") {
    const data = await fetchJson<{ jobs?: { id: number; title: string; absolute_url: string; location?: { name?: string } }[] }>(
      `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`
    );
    return (data.jobs ?? []).map((j) => ({
      externalId: String(j.id),
      title: j.title,
      url: j.absolute_url,
      location: j.location?.name ?? null,
    }));
  }

  if (careers.provider === "lever") {
    const data = await fetchJson<{ id: string; text: string; hostedUrl: string; categories?: { location?: string } }[]>(
      `https://api.lever.co/v0/postings/${slug}?mode=json`
    );
    return data.map((j) => ({
      externalId: j.id,
      title: j.text,
      url: j.hostedUrl,
      location: j.categories?.location ?? null,
    }));
  }

  // ashby
  const data = await fetchJson<{ jobs?: { id: string; title: string; jobUrl?: string; applyUrl?: string; location?: string }[] }>(
    `https://api.ashbyhq.com/posting-api/job-board/${slug}`
  );
  return (data.jobs ?? []).map((j) => ({
    externalId: j.id,
    title: j.title,
    url: j.jobUrl ?? j.applyUrl ?? "",
    location: j.location ?? null,
  }));
}

function titleMatches(title: string, keywords: string[]): boolean {
  if (keywords.length === 0) return true; // no filter configured — take everything
  const lower = title.toLowerCase();
  return keywords.some((k) => lower.includes(k.toLowerCase()));
}

function listingKey(companyId: number, externalId: string): string {
  return `${companyId}:${externalId}`;
}

async function main() {
  const data: CrmData = await loadData();
  const companies = data.companies.filter((c) => c.careers);
  if (companies.length === 0) {
    console.log(`${LOG} no companies have a careers config in data.json — nothing to scan`);
    return;
  }

  const now = new Date().toISOString();
  const byKey = new Map(data.jobs.map((j) => [listingKey(j.company_id, j.id.split(":").pop() ?? j.id), j]));
  let added = 0;
  let closed = 0;

  for (const company of companies) {
    let board: BoardJob[];
    try {
      board = await fetchBoard(company);
    } catch (e) {
      console.error(`${LOG} ${company.name}: fetch failed, skipping (${(e as Error).message})`);
      continue; // do NOT close this company's listings on a failed fetch
    }

    const titleFiltered = board.filter((j) => j.url && titleMatches(j.title, data.settings.roleKeywords));

    // Location policy runs after title matching but excludes nothing: every
    // title-matched listing is written to data.json and gets exactly one
    // location tag (location_ok / location_denied / location_unclear) so
    // callers can filter denied listings out of *their* view (digest,
    // dashboard, bot) without the scanner ever discarding data permanently.
    // No policy configured = default-open = everything tagged location_ok.
    // See crm/location-policy.ts for why title+location are checked together.
    const policy = data.settings.locationPolicy;
    const matched: { job: BoardJob; tags: string[] }[] = [];
    for (const j of titleFiltered) {
      const tags: string[] = TALENT_POOL_RE.test(j.title) ? ["talent_pool"] : [];
      if (hasLocationPolicy(policy)) {
        const { decision } = classifyLocation(j.title, j.location, policy);
        tags.push(decision === "allowed" ? "location_ok" : decision === "denied" ? "location_denied" : "location_unclear");
      } else {
        tags.push("location_ok");
      }
      matched.push({ job: j, tags });
    }

    const seenKeys = new Set(matched.map(({ job }) => listingKey(company.id, job.externalId)));

    for (const { job: j, tags } of matched) {
      const key = listingKey(company.id, j.externalId);
      const existing = byKey.get(key);
      if (existing) {
        existing.last_seen_at = now;
        existing.title = j.title;
        existing.url = j.url;
        existing.location = j.location;
        existing.tags = tags;
        if (existing.status === "closed") {
          existing.status = "new"; // re-opened
          existing.closed_at = null;
        }
      } else {
        const listing: JobListing = {
          id: key,
          company_id: company.id,
          company_name: company.name,
          title: j.title,
          url: j.url,
          location: j.location,
          tags,
          source: company.careers!.provider,
          status: "new",
          first_seen_at: now,
          last_seen_at: now,
          closed_at: null,
        };
        data.jobs.push(listing);
        byKey.set(key, listing);
        added++;
      }
    }

    // Listings for this company that vanished from the board → closed.
    for (const j of data.jobs) {
      if (j.company_id !== company.id || j.status === "closed" || j.status === "dismissed") continue;
      if (!seenKeys.has(j.id)) {
        j.status = "closed";
        j.closed_at = now;
        closed++;
      }
    }

    console.log(`${LOG} ${company.name}: ${matched.length} matching listing(s) on the board`);
  }

  await saveData(data);
  console.log(`${LOG} done — ${added} new, ${closed} closed, ${data.jobs.length} total tracked`);
}

main().catch((e) => {
  console.error(`${LOG} fatal:`, (e as Error).message);
  process.exit(0); // never crash a scheduled run
});
