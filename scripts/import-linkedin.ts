/**
 * LinkedIn connections importer — cross-references your exported 1st-degree
 * connections (Settings & Privacy > Data privacy > Get a copy of your data
 * > Connections) against crm/data.json, in two tiers:
 *
 *   Tier 1 (contact-level): a connection's name matches a contact's name
 *   directly. If the connection's company ALSO matches that contact's
 *   company, it's written as `degree: "1st"` — a confirmed direct line to
 *   the actual decision-maker, the highest-priority signal the CRM has.
 *   Without company corroboration, a name match alone is too weak to trust
 *   automatically (LinkedIn network + common names → real collision risk),
 *   so it's recorded as a `tags` entry for you to eyeball instead.
 *
 *   Tier 2 (company-level): no contact name match, but the connection's
 *   company matches a company in the CRM. Recorded in that company's
 *   contacts' `warm_paths` — "I know someone here," a weaker but still
 *   useful signal.
 *
 * Zero dependencies (hand-rolled CSV parsing) — matches this repo's existing
 * "zero extra dependencies" starter-CRM ethos.
 *
 * Usage:
 *   npm run import-linkedin -- path/to/Connections.csv          (dry run — prints matches, writes nothing)
 *   npm run import-linkedin -- path/to/Connections.csv --apply  (writes to crm/data.json)
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DATA_FILE, loadData, saveData, type Company, type Contact, type CrmData } from "../crm/store";
import { tokenize } from "../src/digest-lib";

const LOG = "[import-linkedin]";

// ============================================================
// CSV parsing — hand-rolled, RFC4180-ish (quoted fields, escaped quotes).
// Does not handle embedded newlines inside a quoted field; LinkedIn's
// connection export doesn't produce those in practice (name/company/title
// fields), so this is a deliberate, documented simplification rather than
// an oversight.
// ============================================================

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function headerIndex(headers: string[], name: string): number {
  return headers.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
}

export interface LinkedInRow {
  firstName: string;
  lastName: string;
  company: string;
  position: string;
  connectedOn: string;
}

/**
 * LinkedIn's export has a few "Notes:" / disclaimer lines before the real
 * header row, so this scans for the first line containing both "First Name"
 * and "Last Name" rather than assuming line 0 is the header.
 */
export function parseLinkedInCsv(raw: string): LinkedInRow[] {
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const headerLineIdx = lines.findIndex((l) => {
    const cols = parseCsvLine(l).map((c) => c.trim().toLowerCase());
    return cols.includes("first name") && cols.includes("last name");
  });
  if (headerLineIdx === -1) {
    throw new Error('no header row containing "First Name" and "Last Name" found — is this LinkedIn\'s Connections.csv?');
  }

  const headers = parseCsvLine(lines[headerLineIdx]).map((h) => h.trim());
  const iFirst = headerIndex(headers, "First Name");
  const iLast = headerIndex(headers, "Last Name");
  const iCompany = headerIndex(headers, "Company");
  const iPosition = headerIndex(headers, "Position");
  const iConnected = headerIndex(headers, "Connected On");

  return lines
    .slice(headerLineIdx + 1)
    .map(parseCsvLine)
    .map((r) => ({
      firstName: (r[iFirst] ?? "").trim(),
      lastName: (r[iLast] ?? "").trim(),
      company: (r[iCompany] ?? "").trim(),
      position: (r[iPosition] ?? "").trim(),
      connectedOn: (r[iConnected] ?? "").trim(),
    }))
    .filter((row) => row.firstName || row.lastName);
}

// ============================================================
// Matching — deliberately stricter than the interactive fuzzy-match
// helpers in src/digest-lib.ts (tokenize() is reused; the scoring here is
// not). Those helpers correct a human-typed query against a handful of
// CRM rows; this runs unattended against thousands of LinkedIn rows and
// writes to the CRM, so false positives are the risk to guard against,
// not false negatives — an unmatched contact just stays as it was.
// ============================================================

/** True only if every token of the CRM company's own name appears in the LinkedIn company string's tokens — e.g. CRM "Datadog" matches LinkedIn "Datadog, Inc." (extra tokens on the LinkedIn side are fine; missing ones are not). */
function companyNameMatches(linkedInCompany: string, crmCompanyName: string): boolean {
  const crmTokens = tokenize(crmCompanyName);
  if (crmTokens.length === 0) return false;
  const liTokens = new Set(tokenize(linkedInCompany));
  return crmTokens.every((t) => liTokens.has(t));
}

function bestCompanyMatch(linkedInCompany: string, companies: Company[]): Company | null {
  if (!linkedInCompany.trim()) return null;
  return companies.find((c) => companyNameMatches(linkedInCompany, c.name)) ?? null;
}

/** True only if every token of the CRM contact's full name appears among the LinkedIn row's first+last name tokens — an exact full-name match, order-independent. */
function contactNameMatches(row: LinkedInRow, contact: Contact): boolean {
  const contactTokens = tokenize(contact.name);
  if (contactTokens.length < 2) return false; // require at least two tokens (first+last) to avoid single-token false positives
  const rowTokens = new Set(tokenize(`${row.firstName} ${row.lastName}`));
  return contactTokens.every((t) => rowTokens.has(t));
}

export interface MatchedPair {
  contact: Contact;
  company: Company;
  row: LinkedInRow;
}

export interface ImportResult {
  confirmed: MatchedPair[]; // Tier 1, corroborated -> degree: "1st"
  unconfirmed: MatchedPair[]; // Tier 1, name only -> tags entry for manual review
  warmPath: MatchedPair[]; // Tier 2 -> warm_paths entry
}

export function runImport(rows: LinkedInRow[], data: CrmData): ImportResult {
  const companyById = new Map(data.companies.map((c) => [c.id, c]));
  const result: ImportResult = { confirmed: [], unconfirmed: [], warmPath: [] };
  const handledContactIds = new Set<number>();

  for (const row of rows) {
    const nameMatches = data.contacts.filter((c) => contactNameMatches(row, c));

    if (nameMatches.length > 0) {
      for (const contact of nameMatches) {
        const company = companyById.get(contact.company_id);
        if (!company) continue;
        const corroborated = !!row.company && companyNameMatches(row.company, company.name);
        const pair: MatchedPair = { contact, company, row };
        (corroborated ? result.confirmed : result.unconfirmed).push(pair);
        handledContactIds.add(contact.id);
      }
      continue; // matched by name — don't also fall through to the weaker company-only tier
    }

    if (row.company) {
      const company = bestCompanyMatch(row.company, data.companies);
      if (company) {
        for (const contact of data.contacts.filter((c) => c.company_id === company.id)) {
          if (handledContactIds.has(contact.id)) continue;
          result.warmPath.push({ contact, company, row });
        }
      }
    }
  }

  return result;
}

function applyResult(result: ImportResult): void {
  for (const { contact, row } of result.confirmed) {
    contact.degree = "1st";
    if (!contact.connection_status || contact.connection_status === "none") {
      contact.connection_status = "connected";
    }
    contact.tags = contact.tags ?? [];
    const label = `linkedin_1st_degree:${row.firstName} ${row.lastName}`;
    if (!contact.tags.includes(label)) contact.tags.push(label);
  }

  for (const { contact, row } of result.unconfirmed) {
    contact.tags = contact.tags ?? [];
    const label = `linkedin_1st_degree_unconfirmed:${row.firstName} ${row.lastName} @ ${row.company || "unknown co"}`;
    if (!contact.tags.some((t) => t.startsWith("linkedin_1st_degree_unconfirmed"))) contact.tags.push(label);
  }

  for (const { contact, company, row } of result.warmPath) {
    contact.warm_paths = contact.warm_paths ?? [];
    const label = `${row.firstName} ${row.lastName} (LinkedIn 1st-degree @ ${company.name})`;
    if (!contact.warm_paths.includes(label)) contact.warm_paths.push(label);
  }
}

// ============================================================
// CLI
// ============================================================

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const csvPath = args.find((a) => !a.startsWith("--"));

  if (!csvPath) {
    console.error(`Usage: npm run import-linkedin -- path/to/Connections.csv [--apply]`);
    process.exit(1);
  }

  const raw = await readFile(csvPath, "utf8");
  const rows = parseLinkedInCsv(raw);
  console.log(`${LOG} parsed ${rows.length} connections from ${csvPath}`);

  const data = await loadData();
  const result = runImport(rows, data);

  console.log(`\n${LOG} CONFIRMED 1st-degree (name + company match) — ${result.confirmed.length}`);
  for (const { contact, company, row } of result.confirmed) {
    console.log(`  \u2713 ${contact.name} (${company.name}) \u2014 was degree=${contact.degree ?? "null"} \u2014 LinkedIn: ${row.firstName} ${row.lastName}`);
  }

  console.log(`\n${LOG} FLAGGED for review (name match, company unconfirmed) — ${result.unconfirmed.length}`);
  for (const { contact, company, row } of result.unconfirmed) {
    console.log(`  ? ${contact.name} (${company.name}) \u2014 LinkedIn: ${row.firstName} ${row.lastName} @ "${row.company || "(blank)"}"`);
  }

  console.log(`\n${LOG} WARM PATH added (company match only) — ${result.warmPath.length}`);
  for (const { contact, company, row } of result.warmPath) {
    console.log(`  + ${contact.name} (${company.name}) \u2014 via ${row.firstName} ${row.lastName}`);
  }

  if (!apply) {
    console.log(`\n${LOG} dry run \u2014 nothing written. Re-run with --apply to write these changes to ${DATA_FILE}.`);
    return;
  }

  applyResult(result);
  await saveData(data);
  console.log(
    `\n${LOG} applied \u2014 ${result.confirmed.length} contacts set to 1st-degree, ${result.unconfirmed.length} flagged for review, ${result.warmPath.length} warm_paths added.`
  );
}

// `file://${process.argv[1]}` string comparison breaks on Windows, where
// import.meta.url uses forward slashes (file:///C:/...) but argv[1] uses
// backslashes (C:\...) — compare resolved filesystem paths instead.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((e) => {
    console.error(`${LOG} fatal:`, (e as Error).message);
    process.exit(1);
  });
}
