/**
 * Starter CRM — a zero-dependency reference implementation of the CRM API
 * contract in README.md, so the copilot works end-to-end out of the box.
 *
 *   npm run crm            (default port 4477, override with CRM_PORT)
 *
 * Storage lives in crm/store.ts: one human-readable JSON file, crm/data.json (gitignored —
 * it's YOUR pipeline). On first run it's created from crm/seed.example.json.
 * Edit it by hand, or better: let Claude/ChatGPT research and write it for
 * you — see crm/PROMPT.md.
 *
 * Implements the full contract:
 *   GET  /api/data    companies, contacts (derived fields), due list, week gauge
 *   POST /api/touch   append an outbound/inbound touch to a contact
 *   POST /api/status  change a company's pipeline status
 *   GET  /api/news    live Google News RSS per company of that tier (30-min cache)
 *   GET  /api/jobs    stored job listings (populate via `npm run jobs-scan`)
 *   POST /api/draft   two LLM DM variants for a contact (src/draft.ts) — same
 *                      flag-check-refuses behavior as the bot's "draft for <name>";
 *                      needs OPENROUTER_API_KEY in .env.local, loaded below
 *   GET  /dashboard   crm/dashboard.html — a single static file, no build step
 *
 * Due logic: a contact is due when their last touch was outbound, at least
 * `settings.followUpDays` ago, with fewer than `settings.parkAfterTouches`
 * total outbound touches, at a company in an active status. Untouched
 * contacts are NOT auto-due — the weekly review proposes those.
 *
 * No auth on any route, including /dashboard and /api/draft: this assumes
 * localhost-only, single-user access — the same trust model the rest of
 * this API already relies on.
 */

import { config } from "dotenv";
config({ path: ".env.local" });

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile as readFileAsync } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadData, saveData, DATA_FILE, type Company, type Contact, type CrmData, type Touch } from "./store";
import { draftVariants, DraftRefusedError } from "../src/draft";
import { JobsearchLLMError } from "../src/llm";
import type { JobsearchContact, JobsearchCompany, JobsearchTouchRecord } from "../src/api";

const PORT = Number(process.env.CRM_PORT ?? 4477);
const LOG = "[crm]";

// GET /dashboard serves this static file — vanilla HTML/JS/CSS, no build
// step. No auth on any route here (including /dashboard): this assumes
// localhost-only, same trust model as the rest of the CRM API.
const HERE = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_FILE = join(HERE, "dashboard.html");

// ---------- derived views ----------

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(["researching", "targeted", "applied", "interviewing"]);

function lastTouch(c: Contact): Touch | undefined {
  return c.touches[c.touches.length - 1];
}

function outbound(c: Contact): Touch[] {
  return c.touches.filter((t) => t.direction === "outbound");
}

function apiData(data: CrmData) {
  const now = Date.now();
  const companyById = new Map(data.companies.map((co) => [co.id, co]));

  const contacts = data.contacts.map((c) => {
    const last = lastTouch(c);
    return {
      ...c,
      lastDirection: last?.direction ?? null,
      lastTouchAt: last?.touched_at ?? null,
      touchCount: outbound(c).length,
      warm_paths: c.warm_paths ?? [],
    };
  });

  const due = data.contacts
    .flatMap((c) => {
      if (c.flag && String(c.flag).trim()) return [];
      const company = companyById.get(c.company_id);
      if (!company || !ACTIVE_STATUSES.has(company.status ?? "")) return [];
      const outs = outbound(c);
      const last = lastTouch(c);
      if (!last || last.direction !== "outbound") return []; // untouched or awaiting-your-reply → not due
      if (outs.length >= data.settings.parkAfterTouches) return [];
      const days = Math.floor((now - new Date(last.touched_at).getTime()) / DAY_MS);
      if (days < data.settings.followUpDays) return [];
      return [
        {
          contact_id: c.id,
          contact_name: c.name,
          company_name: company.name,
          outbound_count: outs.length,
          last_outbound_at: outs[outs.length - 1]?.touched_at ?? null,
          days_since_last_outbound: days,
        },
      ];
    })
    .sort((a, b) => (b.days_since_last_outbound ?? 0) - (a.days_since_last_outbound ?? 0));

  const weeklyOutbound = data.contacts.reduce(
    (n, c) => n + c.touches.filter((t) => t.direction === "outbound" && now - new Date(t.touched_at).getTime() <= 7 * DAY_MS).length,
    0
  );

  return { companies: data.companies, contacts, due, weeklyOutbound, weeklyCap: data.settings.weeklyCap };
}

// ---------- news (live Google News RSS, cached) ----------

const NEWS_CACHE_MS = 30 * 60 * 1000;
const newsCache = new Map<string, { at: number; items: NewsItem[] }>();

interface NewsItem {
  title: string;
  url: string;
  source: string;
  publishedAt: string;
  companyId: number;
  companyName: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim()) : "";
}

async function companyNews(company: Company, perCompany: number): Promise<NewsItem[]> {
  const query = company.news_query ?? `"${company.name}"`;
  const cached = newsCache.get(query);
  if (cached && Date.now() - cached.at < NEWS_CACHE_MS) return cached.items;

  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query + " when:7d")}&hl=en-US&gl=US&ceid=US:en`;
  let xml: string;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    xml = await res.text();
  } catch (e) {
    console.error(`${LOG} news fetch failed for ${company.name}: ${(e as Error).message}`);
    return [];
  }

  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .slice(0, perCompany)
    .map((m) => {
      const block = m[1];
      let title = tag(block, "title");
      const source = tag(block, "source");
      // Google News titles end with " - Source"; strip the duplicate.
      if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
      const pub = tag(block, "pubDate");
      return {
        title,
        url: tag(block, "link"),
        source: source || "Google News",
        publishedAt: pub ? new Date(pub).toISOString() : new Date().toISOString(),
        companyId: company.id,
        companyName: company.name,
      };
    })
    .filter((it) => it.title && it.url);

  newsCache.set(query, { at: Date.now(), items });
  return items;
}

async function apiNews(data: CrmData, tier: string) {
  const companies = data.companies.filter((c) => (c.tier ?? "") === tier && ACTIVE_STATUSES.has(c.status ?? ""));
  const perCompany = companies.length > 6 ? 2 : 3;
  const batches = await Promise.all(companies.map((c) => companyNews(c, perCompany)));
  const items = batches
    .flat()
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime())
    .slice(0, 20);
  return { items };
}

// ---------- jobs ----------

function apiJobs(data: CrmData) {
  const now = Date.now();
  const listings = data.jobs
    .filter((j) => j.status !== "closed" && j.status !== "dismissed")
    .sort((a, b) => new Date(b.first_seen_at).getTime() - new Date(a.first_seen_at).getTime());
  return {
    listings,
    newCount: listings.filter((j) => j.status === "new").length,
    closedRecently: data.jobs.filter((j) => j.closed_at && now - new Date(j.closed_at).getTime() <= 7 * DAY_MS).length,
  };
}

// ---------- http plumbing ----------

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/api/data") {
      return send(res, 200, apiData(await loadData()));
    }

    if (req.method === "POST" && url.pathname === "/api/touch") {
      const body = await readBody(req);
      const data = await loadData();
      const contact = data.contacts.find((c) => String(c.id) === String(body.contactId));
      if (!contact) return send(res, 404, { error: `no contact with id ${body.contactId}` });
      const direction = body.direction === "inbound" ? "inbound" : "outbound";
      contact.touches.push({
        channel: typeof body.channel === "string" ? body.channel : "unknown",
        direction,
        message: typeof body.message === "string" ? body.message : undefined,
        touched_at: new Date().toISOString(),
      });
      // An inbound reply upgrades connection_status; the reply also clears "due".
      if (direction === "inbound") contact.connection_status = "replied";
      await saveData(data);
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/status") {
      const body = await readBody(req);
      const data = await loadData();
      const company = data.companies.find((c) => String(c.id) === String(body.companyId));
      if (!company) return send(res, 404, { error: `no company with id ${body.companyId}` });
      if (typeof body.status !== "string" || !body.status) return send(res, 400, { error: "status required" });
      company.status = body.status;
      await saveData(data);
      return send(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/news") {
      return send(res, 200, await apiNews(await loadData(), url.searchParams.get("tier") ?? "A"));
    }

    if (req.method === "GET" && url.pathname === "/api/jobs") {
      return send(res, 200, apiJobs(await loadData()));
    }

    if (req.method === "POST" && url.pathname === "/api/draft") {
      const body = await readBody(req);
      const data = await loadData();
      // Derived shape (touchCount, lastDirection, warm_paths defaulted) — the
      // same view the bot drafts from via GET /api/data, so a follow-up vs.
      // first-touch prompt reads identically from either surface.
      const view = apiData(data);
      const contact = view.contacts.find((c) => String(c.id) === String(body.contactId));
      if (!contact) return send(res, 404, { error: `no contact with id ${body.contactId}` });
      const company = data.companies.find((c) => String(c.id) === String(contact.company_id));
      // Store's Touch/Contact types lack the [k: string]: unknown index
      // signature JobsearchContact/JobsearchTouchRecord declare — re-literal
      // rather than cast, so excess-property checks still catch real drift.
      const contactForDraft: JobsearchContact = {
        ...contact,
        touches: contact.touches.map((t): JobsearchTouchRecord => ({ ...t })),
      };
      const companyForDraft: JobsearchCompany | undefined = company ? { ...company } : undefined;
      try {
        const variants = await draftVariants(contactForDraft, companyForDraft);
        return send(res, 200, {
          contactId: contact.id,
          contactName: contact.name,
          companyName: company?.name ?? "unknown",
          variantA: variants.a,
          variantB: variants.b,
          warnA: variants.warnA,
          warnB: variants.warnB,
        });
      } catch (e) {
        if (e instanceof DraftRefusedError) {
          return send(res, 403, { error: "refused", flag: e.flag });
        }
        if (e instanceof JobsearchLLMError) {
          return send(res, 502, { error: e.message });
        }
        throw e;
      }
    }

    if (req.method === "GET" && url.pathname === "/dashboard") {
      const html = await readFileAsync(DASHBOARD_FILE, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    return send(res, 404, {
      error: "not found",
      endpoints: [
        "GET /api/data",
        "POST /api/touch",
        "POST /api/status",
        "GET /api/news?tier=A",
        "GET /api/jobs",
        "POST /api/draft",
        "GET /dashboard",
      ],
    });
  } catch (e) {
    console.error(`${LOG} ${req.method} ${url.pathname} failed:`, (e as Error).message);
    return send(res, 500, { error: (e as Error).message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`${LOG} listening on http://127.0.0.1:${PORT} (data: ${DATA_FILE})`);
});
