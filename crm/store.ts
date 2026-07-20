/**
 * Storage layer for the starter CRM — types + atomic JSON-file persistence.
 *
 * Split out from server.ts so crm/jobs-scan.ts can import the store WITHOUT
 * booting the HTTP server (server.ts has a top-level .listen()).
 *
 * The database is one human-readable file, crm/data.json (gitignored — it's
 * YOUR pipeline), created from crm/seed.example.json on first use. Override
 * the location with CRM_DATA_FILE.
 */

import { readFile, writeFile, rename, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { LocationPolicy } from "./location-policy";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_FILE = process.env.CRM_DATA_FILE ?? join(HERE, "data.json");
const SEED_FILE = join(HERE, "seed.example.json");

export interface Touch {
  channel: string;
  direction: "inbound" | "outbound";
  message?: string;
  touched_at: string;
}

export interface Company {
  id: number;
  name: string;
  tier: string | null;
  track: string | null;
  role_title: string | null;
  status: string | null;
  /** Optional job-board config for crm/jobs-scan.ts. */
  careers?: { provider: "greenhouse" | "lever" | "ashby"; slug: string };
  /** Optional override for the Google News query (defaults to the company name). */
  news_query?: string;
}

export interface Contact {
  id: number;
  company_id: number;
  name: string;
  title: string | null;
  persona: string | null; // "hiring_manager" | "recruiter" | "peer" | ...
  degree: string | null; // "1st" | "2nd" | "3rd"
  connection_status: string | null; // "none" | "requested" | "connected" | "replied"
  hook?: string | null;
  confidence?: string | null; // "high" | "medium" | "low"
  flag?: string | null; // set to refuse drafting (e.g. "do not contact") — blocking, checked by bot-worker.ts
  /** Informational markers that do NOT block drafting — e.g. "linkedin_1st_degree" or
   *  "linkedin_1st_degree_unconfirmed" (see scripts/import-linkedin.ts). Deliberately
   *  separate from `flag`, which specifically means "refuse to draft outreach." */
  tags?: string[];
  warm_paths?: string[];
  touches: Touch[];
}

export interface JobListing {
  id: string;
  company_id: number;
  company_name: string;
  title: string;
  url: string;
  location?: string | null;
  /** Non-exclusionary markers surfaced in the digest — "talent_pool" (evergreen
   *  posting, not a live req) and/or "location_unclear" (remote with no country
   *  signal either way). Set by crm/jobs-scan.ts; see crm/location-policy.ts. */
  tags?: string[];
  source: string;
  status: "new" | "seen" | "tracked" | "closed" | "dismissed";
  first_seen_at: string;
  last_seen_at: string;
  closed_at?: string | null;
}

export interface CrmData {
  settings: {
    weeklyCap: number;
    followUpDays: number;
    parkAfterTouches: number;
    roleKeywords: string[];
    /** Optional — see crm/location-policy.ts. Unset = no location filtering
     *  (same default-open behavior as an empty roleKeywords list). */
    locationPolicy?: LocationPolicy;
  };
  companies: Company[];
  contacts: Contact[];
  jobs: JobListing[];
}

export async function loadData(): Promise<CrmData> {
  if (!existsSync(DATA_FILE)) {
    await copyFile(SEED_FILE, DATA_FILE);
    console.log(`[crm-store] created ${DATA_FILE} from seed.example.json — edit it (or see crm/PROMPT.md)`);
  }
  return JSON.parse(await readFile(DATA_FILE, "utf8")) as CrmData;
}

export async function saveData(data: CrmData): Promise<void> {
  const tmp = `${DATA_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, DATA_FILE);
}
