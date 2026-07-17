/**
 * Demo renderer — feeds anonymized fixture data through the REAL composers
 * (composeDigestV2, composeDueReply, composePipelineSummary, composeDraftCard)
 * and writes Telegram-styled HTML pages to demo/out/, one per function.
 * Screenshot them for the README:
 *
 *   DASHBOARD_URL=https://example.com/board npx tsx demo/render.ts
 *   for f in demo/out/*.html; do chrome --headless --screenshot=... $f; done
 *
 * It temporarily writes demo hooks.json/weekplan.json into the state dir so
 * the digest shows its richest form (HOOKS + week-plan progress) — existing
 * files are backed up and restored.
 */

import { mkdir, writeFile, readFile, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  composeDigestV2,
  composeDueReply,
  composePipelineSummary,
  composeDraftCard,
  JOBSEARCH_STATE_DIR,
  type InlineKeyboard,
} from "../src/digest-lib";
import type { JobsearchData, JobsearchJobsData } from "../src/api";
import { esc, b, i, header, kv, bullets, card } from "../src/tg-format";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");

// ---------- anonymized fixture data ----------

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

const companies = [
  { id: 1, name: "Acme AI", tier: "A", track: "ai_ops", role_title: "Forward Deployed Engineer", status: "targeted" },
  { id: 2, name: "Nimbus Labs", tier: "A", track: "ai_ops", role_title: "Solutions Engineer", status: "applied" },
  { id: 3, name: "Vector North", tier: "B", track: "sales", role_title: "Enterprise AE", status: "interviewing" },
];

// 15 contacts so the locked week plan reads "6 of 15 touched".
const contacts = Array.from({ length: 15 }, (_, idx) => {
  const id = idx + 1;
  const touched = id <= 6; // touched since the plan locked (2 days ago)
  const awaiting = id === 7 || id === 8; // inbound last → "awaiting you"
  return {
    id,
    company_id: (id % 3) + 1,
    name: ["Jane Porter", "Sam Okafor", "Priya Nair", "Leo Grant", "Mia Chen", "Omar Haddad", "Ana Silva", "Tom Becker", "Zoe Park", "Raj Patel", "Eva Novak", "Ben Ito", "Lucy Adler", "Max Weber", "Nia Jones"][idx],
    title: idx % 3 === 0 ? "Head of Engineering" : idx % 3 === 1 ? "Technical Recruiter" : "Solutions Engineer",
    persona: idx % 3 === 0 ? "hiring_manager" : idx % 3 === 1 ? "recruiter" : "peer",
    degree: "2nd",
    connection_status: awaiting ? "replied" : id <= 6 ? "requested" : "none",
    lastDirection: (awaiting ? "inbound" : touched ? "outbound" : null) as "inbound" | "outbound" | null,
    lastTouchAt: touched || awaiting ? daysAgo(1) : null,
    touchCount: touched ? 1 : 0,
    touches: touched
      ? [{ channel: "linkedin_message", direction: "outbound" as const, message: "Intro DM", touched_at: daysAgo(1) }]
      : awaiting
        ? [
            { channel: "linkedin_message", direction: "outbound" as const, message: "Intro DM", touched_at: daysAgo(3) },
            { channel: "linkedin_message", direction: "inbound" as const, message: "Keen to chat", touched_at: daysAgo(1) },
          ]
        : [],
    warm_paths: id === 1 ? ["A. Mutual", "B. Friend"] : [],
  };
});

const data: JobsearchData = {
  companies,
  contacts,
  due: [
    { contact_id: 9, contact_name: "Zoe Park", company_name: "Acme AI", outbound_count: 2, last_outbound_at: daysAgo(6), days_since_last_outbound: 6 },
    { contact_id: 10, contact_name: "Raj Patel", company_name: "Nimbus Labs", outbound_count: 1, last_outbound_at: daysAgo(5), days_since_last_outbound: 5 },
    { contact_id: 11, contact_name: "Eva Novak", company_name: "Vector North", outbound_count: 2, last_outbound_at: daysAgo(4), days_since_last_outbound: 4 },
  ],
  weeklyOutbound: 9,
  weeklyCap: 15,
};

const jobsData: JobsearchJobsData = {
  listings: [
    { id: "1:101", company_name: "Acme AI", title: "Forward Deployed Engineer", url: "https://example.com/jobs/fde", status: "new" },
    { id: "2:202", company_name: "Nimbus Labs", title: "Solutions Engineer, AI", url: "https://example.com/jobs/se", status: "new" },
  ],
  newCount: 2,
  closedRecently: 1,
};

const demoHooks = {
  generatedAt: new Date().toISOString(),
  hooks: [
    { company: "Acme AI", title: "Acme AI raises $40M Series B", url: "https://example.com/news/1", angle: "Congratulate on the Series B, ask how the FDE team scales with it.", score: 5 },
    { company: "Nimbus Labs", title: "Nimbus launches agent platform", url: "https://example.com/news/2", angle: "Reference the agent platform launch, tie to your own agent work.", score: 4 },
    { company: "Vector North", title: "Vector North lands enterprise deal", url: "https://example.com/news/3", angle: "Mention the enterprise win, ask about the AE team's next quarter.", score: 3 },
  ],
};

const demoWeekPlan = {
  lockedAt: daysAgo(2),
  contacts: contacts.map((c) => ({ id: c.id, name: c.name, company: companies[(c.id % 3)]?.name ?? "Acme AI" })),
};

// ---------- Telegram-styled HTML shell ----------

interface Msg {
  from: "user" | "bot";
  html: string;
  buttons?: InlineKeyboard;
}

function renderButtons(kb: InlineKeyboard): string {
  const rows = kb
    .map((row) => `<div class="krow">${row.map((btn) => `<div class="btn">${esc(btn.text)}</div>`).join("")}</div>`)
    .join("");
  return `<div class="kb">${rows}</div>`;
}

function page(title: string, msgs: Msg[]): string {
  const body = msgs
    .map((m) => {
      const bubble = `<div class="msg ${m.from}">${m.html}</div>`;
      return m.buttons?.length ? bubble + renderButtons(m.buttons) : bubble;
    })
    .join("\n");
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body{margin:0;background:#0b1420;display:flex;justify-content:center;font:15px/1.45 -apple-system,"Segoe UI",Roboto,sans-serif}
  .chat{width:520px;padding:26px 14px 30px;box-sizing:border-box;display:flex;flex-direction:column;gap:10px}
  .label{color:#54708a;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin:0 4px 4px}
  .msg{max-width:94%;border-radius:14px;padding:11px 14px;white-space:pre-wrap;overflow-wrap:break-word;color:#e7edf3}
  .bot{background:#182533;align-self:flex-start;border-bottom-left-radius:4px}
  .user{background:#2b5278;align-self:flex-end;border-bottom-right-radius:4px}
  .msg a{color:#6ab3f3;text-decoration:none}
  .msg b{color:#fff}
  .msg i{color:#8fa3b3}
  .msg code{background:#0e1a26;border-radius:4px;padding:1px 5px;font:13px ui-monospace,Menlo,monospace}
  .msg pre{background:#0e1a26;border-radius:8px;padding:10px 12px;font:12.5px/1.5 ui-monospace,Menlo,monospace;white-space:pre-wrap;margin:6px 0 2px}
  .kb{display:flex;flex-direction:column;gap:4px;align-self:flex-start;width:94%;margin-top:-4px}
  .krow{display:flex;gap:4px}
  .btn{flex:1;background:rgba(122,177,226,.12);color:#8fc1ef;text-align:center;border-radius:8px;padding:8px 8px;font-size:13.5px}
</style>
<body><div class="chat"><div class="label">${esc(title)}</div>
${body}
</div>`;
}

// ---------- weekly-review + confirm-flow mirrors (module-private in the workers) ----------

function weeklyReviewCard(): { html: string; buttons: InlineKeyboard } {
  const html = card(
    header("📊", "WEEK REVIEW — Jul 11 - Jul 17"),
    "",
    kv("Sends", "9/15"),
    kv("Replies this week", "3 (33% of sends)"),
    kv("Connection accept rate", "5/8 (63%)"),
    b("Reply rate by persona:"),
    bullets(["hiring_manager: 2/4 (50%)", "recruiter: 1/3 (33%)", "peer: 0/2 (0%)"]),
    kv("Park candidates (3+ touches, no reply)", 1),
    "",
    esc(
      "Nine sends against a cap of fifteen, three replies. Hiring managers are answering at twice the rate of recruiters, so next week's batch should lean that way. One contact is at three touches with no reply and should be parked."
    ),
    "",
    b("PROPOSED NEXT 15"),
    contacts.slice(0, 5).map((c, idx) => `${idx + 1}. ${esc(c.name)} (${esc(companies[c.id % 3]?.name ?? "Acme AI")})`).join("\n") + "\n…",
  );
  return {
    html,
    buttons: [[{ text: "Lock this list", callback_data: "x" }, { text: "Skip week", callback_data: "x" }]],
  };
}

function replyConfirmCard(): { html: string; buttons: InlineKeyboard } {
  const html = card(
    `Log inbound reply — ${b("Jane Porter")} (Acme AI, Head of Engineering)?`,
    i(`"said she's keen to chat next week"`)
  );
  return {
    html,
    buttons: [[{ text: "✅ Log it", callback_data: "x" }, { text: "Cancel", callback_data: "x" }]],
  };
}

// ---------- state-dir juggling so the digest shows hooks + week plan ----------

async function withDemoState<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(JOBSEARCH_STATE_DIR, { recursive: true });
  const files = ["hooks.json", "weekplan.json"];
  const backups: Record<string, boolean> = {};
  for (const f of files) {
    const p = join(JOBSEARCH_STATE_DIR, f);
    if (existsSync(p)) {
      await rename(p, `${p}.demo-backup`);
      backups[f] = true;
    }
  }
  await writeFile(join(JOBSEARCH_STATE_DIR, "hooks.json"), JSON.stringify(demoHooks), "utf8");
  await writeFile(join(JOBSEARCH_STATE_DIR, "weekplan.json"), JSON.stringify(demoWeekPlan), "utf8");
  try {
    return await fn();
  } finally {
    for (const f of files) {
      const p = join(JOBSEARCH_STATE_DIR, f);
      await rm(p, { force: true });
      if (backups[f]) await rename(`${p}.demo-backup`, p);
    }
  }
}

// ---------- main ----------

async function main() {
  await mkdir(OUT, { recursive: true });

  const digest = await withDemoState(() => composeDigestV2(data, [], jobsData));
  await writeFile(join(OUT, "digest.html"), page("Morning digest (8:00 push)", [{ from: "bot", html: digest.text, buttons: digest.buttons }]));

  const due = composeDueReply(data);
  await writeFile(
    join(OUT, "due.html"),
    page("Bot command: due", [{ from: "user", html: "due" }, { from: "bot", html: due.text, buttons: due.buttons }])
  );

  await writeFile(
    join(OUT, "pipeline.html"),
    page("Bot command: pipeline", [{ from: "user", html: "pipeline" }, { from: "bot", html: composePipelineSummary(data) }])
  );

  const draft = composeDraftCard({
    name: "Jane Porter",
    company: "Acme AI",
    touchNumber: 1,
    variantA:
      "Hi Jane, congrats on the Series B. I'm an enterprise seller who also ships production AI agent systems, and Acme's FDE role is the exact overlap. Proof over claims: https://example.com/portfolio. SF-based, can start fast. Worth 20 minutes?",
    variantB:
      "Hi Jane, your team's Series B news made me look closer at Acme's FDE opening. I close enterprise deals by day and run a production agent system at night, which felt relevant to how you're scaling. Walkthrough here: https://example.com/portfolio. Open to a short call?",
  });
  await writeFile(
    join(OUT, "draft.html"),
    page("Bot command: draft for <name>", [
      { from: "user", html: "draft for jane" },
      {
        from: "bot",
        html: draft,
        buttons: [
          [{ text: "Logged: sent A", callback_data: "x" }],
          [{ text: "Logged: sent B", callback_data: "x" }],
          [{ text: "Discard", callback_data: "x" }],
        ],
      },
    ])
  );

  const confirm = replyConfirmCard();
  await writeFile(
    join(OUT, "reply-log.html"),
    page("Bot command: reply from <name>", [
      { from: "user", html: "reply from jane said she's keen to chat next week" },
      { from: "bot", html: confirm.html, buttons: confirm.buttons },
    ])
  );

  const weekly = weeklyReviewCard();
  await writeFile(
    join(OUT, "weekly-review.html"),
    page("Sunday review (weekly)", [{ from: "bot", html: weekly.html, buttons: weekly.buttons }])
  );

  console.log(`[demo] wrote 6 pages to ${OUT}`);
}

main().catch((e) => {
  console.error("[demo] fatal:", e);
  process.exit(1);
});
