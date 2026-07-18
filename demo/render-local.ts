/**
 * Local-install demo renderer — captures what the copilot looks like ON YOUR
 * MACHINE after install: the starter CRM's live JSON API in a browser window,
 * and the install/run terminal session.
 *
 *   npm run crm                             # in one shell (any data)
 *   CRM_API_URL=http://127.0.0.1:4477 npx tsx demo/render-local.ts
 *
 * The browser page embeds the REAL response fetched from your running CRM —
 * nothing is mocked except the window chrome around it. Screenshot with
 * headless Chrome (see README's screenshot note).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "out");
const CRM = process.env.CRM_API_URL ?? "http://127.0.0.1:4477";

// ---------- tiny JSON syntax highlighter ----------

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function highlightJson(json: string): string {
  return escapeHtml(json)
    .replace(/"([^"]+)":/g, '<span class="k">"$1"</span>:')
    .replace(/: "((?:[^"\\]|\\.)*)"/g, ': <span class="s">"$1"</span>')
    .replace(/: (-?\d+(?:\.\d+)?)/g, ': <span class="n">$1</span>')
    .replace(/: (true|false|null)/g, ': <span class="b">$1</span>');
}

// ---------- browser-window mockup ----------

function browserPage(urlShown: string, json: string): string {
  return `<!doctype html><meta charset="utf-8">
<style>
  body{margin:0;background:#0b1420;padding:34px;font-family:-apple-system,"Segoe UI",Roboto,sans-serif}
  .win{width:940px;border-radius:12px;overflow:hidden;background:#101b29;border:1px solid rgba(255,255,255,.09);box-shadow:0 24px 70px rgba(0,0,0,.55)}
  .bar{display:flex;align-items:center;gap:8px;background:#182533;padding:10px 14px}
  .dot{width:12px;height:12px;border-radius:50%}
  .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .url{flex:1;margin-left:10px;background:#0e1a26;border-radius:8px;padding:7px 12px;color:#9fb3c4;font-size:13.5px;display:flex;align-items:center;gap:8px}
  .lock{opacity:.6;font-size:12px}
  .host{color:#e7edf3}
  pre{margin:0;padding:20px 24px;font:13px/1.55 ui-monospace,Menlo,monospace;color:#c6d4e0;white-space:pre-wrap;max-height:540px;overflow:hidden;
      -webkit-mask-image:linear-gradient(to bottom,black 88%,transparent 100%)}
  .k{color:#7fb8ec}.s{color:#9ece8f}.n{color:#e0b774}.b{color:#c792ea}
</style>
<body><div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
    <div class="url"><span class="lock">⌂</span><span class="host">${escapeHtml(urlShown)}</span></div>
  </div>
  <pre>${highlightJson(json)}</pre>
</div>`;
}

// ---------- terminal mockup (real log lines from the actual scripts) ----------

function terminalPage(lines: { cmd?: string; out?: string }[]): string {
  const body = lines
    .map((l) =>
      l.cmd !== undefined
        ? `<div class="line"><span class="p">~/jobsearch-telegram-copilot $</span> <span class="c">${escapeHtml(l.cmd)}</span></div>`
        : `<div class="line o">${escapeHtml(l.out ?? "")}</div>`
    )
    .join("\n");
  return `<!doctype html><meta charset="utf-8">
<style>
  body{margin:0;background:#0b1420;padding:34px;font-family:-apple-system,"Segoe UI",Roboto,sans-serif}
  .win{width:860px;border-radius:12px;overflow:hidden;background:#0d1520;border:1px solid rgba(255,255,255,.09);box-shadow:0 24px 70px rgba(0,0,0,.55)}
  .bar{display:flex;align-items:center;gap:8px;background:#182533;padding:10px 14px;color:#54708a;font-size:13px}
  .dot{width:12px;height:12px;border-radius:50%}
  .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .title{flex:1;text-align:center;margin-right:52px}
  .body{padding:18px 22px 24px;font:13px/1.7 ui-monospace,Menlo,monospace}
  .p{color:#5b7083}.c{color:#e7edf3}.o{color:#8fa9bd}
  .line{white-space:pre-wrap}
  .line+.line .p{margin-top:8px}
</style>
<body><div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span class="title">jobsearch-telegram-copilot — zsh</span></div>
  <div class="body">${body}</div>
</div>`;
}

// ---------- main ----------

async function main() {
  await mkdir(OUT, { recursive: true });

  const res = await fetch(`${CRM}/api/data`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`CRM ${CRM} answered ${res.status} — is \`npm run crm\` running?`);
  const pretty = JSON.stringify(await res.json(), null, 2);

  await writeFile(join(OUT, "crm-api.html"), browserPage("127.0.0.1:4477/api/data", pretty));

  await writeFile(
    join(OUT, "install-terminal.html"),
    terminalPage([
      { cmd: "npm install" },
      { out: "added 7 packages in 8s" },
      { cmd: "npm run find-chat-id" },
      { out: "[jobsearch-find-chat-id] chat ids seen:\n  123456789  (private)  yourname\n\nSet TELEGRAM_CHAT_ID to the id for your job-search group in .env.local." },
      { cmd: "npm run crm &" },
      { out: "[crm-store] created crm/data.json from seed.example.json — edit it (or see crm/PROMPT.md)\n[crm] listening on http://127.0.0.1:4477 (data: crm/data.json)" },
      { cmd: "npm run jobs-scan" },
      { out: "[jobs-scan] Acme AI: 3 matching listing(s) on the board\n[jobs-scan] Nimbus Labs: 2 matching listing(s) on the board\n[jobs-scan] done — 5 new, 0 closed, 5 total tracked" },
      { cmd: "npm run digest" },
      { out: "[jobsearch-digest] sent: 1 due, 3/15 outbound this week, 4 news items, 5 new roles" },
      { cmd: "npm run bot" },
      { out: "[jobsearch-bot] starting, long-polling the dedicated bot (chat 123456789)\n[jobsearch-bot] polling" },
    ])
  );

  console.log(`[demo-local] wrote crm-api.html + install-terminal.html to ${OUT}`);
}

main().catch((e) => {
  console.error("[demo-local] fatal:", (e as Error).message);
  process.exit(1);
});
