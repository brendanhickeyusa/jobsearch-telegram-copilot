/**
 * Copy this file to voice.config.ts (same pattern as .env.example ->
 * .env.local) and edit THAT copy — voice.config.ts is gitignored, so your
 * personal positioning never lands in a commit or a public fork/PR:
 *
 *   cp voice.config.example.ts voice.config.ts
 *
 * Everything the LLM writes (DM drafts, news-hook angles, the weekly
 * narrative) is constrained by the rules and templates below. The defaults
 * here are deliberately generic placeholders: fill in your own positioning,
 * templates, and red lines in your voice.config.ts copy before using the
 * drafter.
 *
 * Keep it honest to how YOU write. The point of the voice rules is that a
 * recruiter can't tell a drafted message from one you typed yourself.
 */

/** Link included in every DM (portfolio, personal site, live demo — whatever proves your story). */
export const HOOK_URL = "https://your-portfolio.example.com";

/** Hard length caps enforced by the drafter (LinkedIn-friendly defaults). */
export const DM_MAX_WORDS = 120;
export const CONNECTION_NOTE_MAX_CHARS = 300;

/**
 * One sentence describing who the sender is — prefixed to the drafter's
 * system prompt. Write it in third person.
 */
export const SENDER_CONTEXT =
  "You write short LinkedIn outreach messages for [Your Name], a [current role] who [one-line differentiator], looking for their next role.";

/** Words that read as AI-generated hype — never allowed in outreach copy. */
export const AI_TELL_WORDS = [
  "thrilled",
  "passionate",
  "excited to",
  "leverage",
  "synergy",
  "delve",
  "honed",
];

/**
 * Hard constraints — fed verbatim into every drafting system prompt.
 * Add your own red lines (topics you never want mentioned, the only metrics
 * you allow, your exact positioning phrase) where marked.
 */
export const VOICE_RULES = `
Hard constraints, no exceptions:
- No em-dashes anywhere (— or –). Use a period or a comma instead.
- No hype or AI-tell words: ${AI_TELL_WORDS.join(", ")}.
- Zero emojis.
- Concrete and plain. No filler, no adjectives doing the work nouns should do.
- Never invent a number, metric, or achievement that isn't provided to you.
- [ADD YOUR RED LINES HERE: topics never to mention, claims never to make.]
- [ADD YOUR POSITIONING HERE: the one-line framing of who you are, always current-tense.]
- LinkedIn DM: ${DM_MAX_WORDS} words max.
- Connection request note: ${CONNECTION_NOTE_MAX_CHARS} characters max, and it NEVER includes the link.
- Every DM (not a connection note) links ${HOOK_URL} exactly once.
- If the contact has a hook on file, you MUST use it as the opening or near-opening line. Generic sends are not allowed.
`.trim();

// ============================================================
// Style templates — one per persona. The drafter shows the closest template
// to the model as a style example (it personalizes, it does not copy
// verbatim). Rewrite these in your own words and story.
// ============================================================

export const TEMPLATE_A_HIRING_MANAGER = `Hi [Name], I saw [Company] is hiring a [role title]. I'm a [current role]
who also [your differentiator: what you build/do outside the day job].

That mix of [skill 1] and [skill 2] is exactly what this role needs, and I
can show it rather than claim it: ${HOOK_URL}

I'm [location]-based and can start fast. Worth 20 minutes?`;

export const TEMPLATE_B_RECRUITER = `Hi [Name], I'm applying for [role title] at [Company]. Quick background:
I'm a [current role] ([one allowed metric]) who also [your differentiator],
with proof here: ${HOOK_URL}

[Location]-based, available immediately. Happy to share anything else that
helps you route this.`;

export const TEMPLATE_C_PEER = `Hi [Name], I'm looking at the [role title] opening on your team and would
rather hear what the job is actually like than guess from the posting. I'm a
[current role] who [your differentiator], so I'm trying to figure out if the
day-to-day matches that mix.

Would you be open to 15 minutes? Happy to trade notes on what I've built:
${HOOK_URL}`;

export const TEMPLATE_D_CONNECTION_NOTE = `Hi [Name], I'm a [current role] who [your differentiator]. [Company]'s
[role title] role is the exact overlap of those two things. Would love to
connect.`;

export const PERSONALIZATION_RULE = `Every sent message must swap in one specific hook per person (their post, talk,
podcast, or a concrete product detail) replacing or augmenting the first line.
No hook found = use a concrete product detail from the company's docs. Generic
sends are not allowed.`;

/**
 * CRM companies excluded from the weekly review's "untouched high-value"
 * proposals — e.g. a bucket company you use for general networking contacts
 * rather than a real hiring target.
 */
export const EXCLUDED_COMPANY_NAMES: string[] = [];
