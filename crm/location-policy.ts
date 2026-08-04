/**
 * Location policy — classifies a job listing as allowed / denied / unclear
 * against a personal geography policy (see `settings.locationPolicy` in
 * crm/data.json — this file has no hardcoded cities or countries; those are
 * yours to configure, same pattern as `settings.roleKeywords`).
 *
 * WHY THIS EXISTS: Greenhouse/Lever/Ashby's structured `location` field is
 * unreliable. Real example: a GitLab Greenhouse posting titled
 * "Account Executive - Italy" reports `location: "Remote"` — the only
 * country signal is the title suffix, not the location field. So
 * classification reads title + location together as one haystack rather
 * than trusting either field alone.
 *
 * Default posture is deny-unless-allowed, not allow-unless-denied: given the
 * location field's known blind spots, a listing with no matching signal is
 * excluded — or flagged "unclear" if it's remote with no country signal
 * either way — rather than silently let through. If that's too strict for
 * your use case, just leave `locationPolicy` unset in settings (same
 * default-open behavior as an empty `roleKeywords` list): no policy, no
 * filtering, nothing in this file runs.
 */

export interface LocationPolicy {
  /**
   * Substrings (case-insensitive) that immediately allow a listing wherever
   * they appear in title+location — real geography: office cities, home
   * state/territory names, etc. Matching one of these is sufficient on its
   * own, no co-occurrence needed.
   */
  geoAllow: string[];
  /**
   * Substrings that only count as an allow signal together with a
   * `remoteIndicators` match — ambiguous region/market labels like
   * "US"/"USA" that can describe a company's market ("US customers")
   * without the role itself being remote-eligible. A bare match here with
   * no remote indicator present is not enough to allow the listing.
   */
  remoteAllow: string[];
  /**
   * Substrings that immediately deny a listing, even if an allow token is
   * also present. Checked first, and wins on conflict — a defensive
   * guard against a foreign posting that happens to also contain an
   * allow token (e.g. a "US-owned" boilerplate line). Typically: non-US
   * country and region names ("italy", "emea", "uk", "india", ...).
   */
  deny: string[];
  /**
   * Substrings indicating a remote-type posting (typically just
   * ["remote"]). Used only to decide whether a no-signal listing is
   * "unclear" (remote, ambiguous — worth a human glance) vs "denied" (a
   * concrete named location that isn't on the allow list).
   */
  remoteIndicators: string[];
}

export type LocationDecision = "allowed" | "denied" | "unclear";

export interface LocationClassification {
  decision: LocationDecision;
  reason: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Word-boundary containment, not plain substring: a short token like "CA"
 * must match as its own word, not as a slice of "Chicago". Plain
 * `.includes()` was tried first and produced exactly that false positive in
 * testing — this replaces it rather than working around it with manual
 * space-padding, which has its own edge cases at string start/end.
 */
function containsAny(haystack: string, tokens: string[]): string | null {
  for (const t of tokens) {
    const needle = t.trim().toLowerCase();
    if (!needle) continue;
    const pattern = new RegExp(`\\b${escapeRegExp(needle)}\\b`, "i");
    if (pattern.test(haystack)) return t;
  }
  return null;
}

/**
 * Classifies one listing. Title and location are combined into a single
 * lowercased haystack because in practice the country/region signal can
 * live in either field depending on the provider and the company's own
 * posting conventions (see file header).
 */
export function classifyLocation(
  title: string,
  location: string | null | undefined,
  policy: LocationPolicy
): LocationClassification {
  const haystack = `${title} ${location ?? ""}`.toLowerCase();

  const deny = containsAny(haystack, policy.deny);
  if (deny) return { decision: "denied", reason: `matched deny token "${deny}"` };

  const geoAllow = containsAny(haystack, policy.geoAllow);
  if (geoAllow) return { decision: "allowed", reason: `matched geoAllow token "${geoAllow}"` };

  const remote = containsAny(haystack, policy.remoteIndicators);
  if (remote) {
    const remoteAllow = containsAny(haystack, policy.remoteAllow);
    if (remoteAllow) {
      return { decision: "allowed", reason: `matched remoteAllow token "${remoteAllow}" with remote indicator "${remote}"` };
    }
    return { decision: "unclear", reason: "remote with no location signal either way" };
  }

  return { decision: "denied", reason: "named location outside policy, and not remote" };
}

/** True when a real policy is configured. Unset/empty settings.locationPolicy = no filtering. */
export function hasLocationPolicy(policy: LocationPolicy | undefined | null): policy is LocationPolicy {
  return !!policy && (policy.geoAllow.length > 0 || policy.remoteAllow.length > 0 || policy.deny.length > 0);
}
