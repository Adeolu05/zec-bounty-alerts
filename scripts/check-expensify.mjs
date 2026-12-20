// Watches Expensify/App for new paid jobs: an issue gets the "Help Wanted"
// label when Expensify opens it to outside contributors (usually $250).
// Proposals are first come, first served, so the alert has to be quick.
// For each new job it opens an issue in this repo (GitHub notifies you) and,
// if TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, sends a Telegram
// message. The issues here are the memory of what was already sent.
//
// Uses only Node 20+ built-ins. Expensify/App is public, so this repo's
// GITHUB_TOKEN can read it.

const SOURCE = process.env.EXPENSIFY_REPO || "Expensify/App";
const LABEL = "Help Wanted";
// Only jobs whose Help Wanted label is this recent. A job opened hours ago
// already has a crowd of proposals, and the first run must not alert every
// job that is open today.
const LOOKBACK_HOURS = Number(process.env.LOOKBACK_HOURS || 6);
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN || 10);
const MARKER = /<!-- expensify:(\d{1,9}) -->/;
// Labels that mean the job is finished or being paid out.
const CLOSED_LABELS = new Set(["Awaiting Payment"]);

// Open issues (not pull requests) that are still looking for proposals.
export function openJobs(issues) {
  return issues.filter(
    (i) =>
      i &&
      Number.isInteger(i.number) &&
      !i.pull_request &&
      i.state === "open" &&
      (i.labels || []).some((l) => l?.name === LABEL) &&
      !(i.labels || []).some((l) => CLOSED_LABELS.has(l?.name)) &&
      !/due for payment/i.test(i.title || ""),
  );
}

// When Help Wanted was last added, from the issue's events (newest wins).
export function helpWantedAt(events) {
  let at = null;
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.event === "labeled" && e.label?.name === LABEL) {
      const t = new Date(e.created_at).getTime();
      if (Number.isFinite(t) && (at === null || t > at)) at = t;
    }
  }
  return at;
}

export function isFresh(labeledAt, now = new Date()) {
  return (
    labeledAt !== null &&
    labeledAt <= now.getTime() + 60 * 1000 &&
    now.getTime() - labeledAt <= LOOKBACK_HOURS * 60 * 60 * 1000
  );
}

// Adding a label updates an issue, so one not updated within the lookback
// cannot have a fresh label: skip it without reading its events.
export function updatedRecently(job, now = new Date()) {
  const t = new Date(job?.updated_at).getTime();
  return Number.isFinite(t) && now.getTime() - t <= LOOKBACK_HOURS * 60 * 60 * 1000;
}

// "[$250] Chat menu ..." -> "$250". Null when the title names no price.
export function priceOf(title) {
  const m = /\[\$([\d,]{1,7})\]/.exec(String(title || ""));
  return m ? `$${m[1]}` : null;
}

// Proposals already posted, and whether Expensify's MelvinBot posted one.
export function proposalStats(comments) {
  const list = (Array.isArray(comments) ? comments : []).filter((c) =>
    /^\s*#{1,3}\s*proposal\b/im.test(c?.body || ""),
  );
  return {
    count: list.length,
    melvin: list.some((c) => /melvin/i.test(c?.user?.login || "")),
  };
}

// Text from Expensify goes into GitHub markdown here: stop it from
// @-mentioning people, linking issue numbers in this repo or planting a marker.
export function neutralize(text) {
  return String(text ?? "")
    .replace(/@/g, "@\u200b")
    .replace(/#(\d)/g, "#\u200b$1")
    .replace(/<!--/g, "&lt;!--");
}

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function utc(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function formatIssue(job, labeledAt, stats) {
  const price = priceOf(job.title);
  const title = neutralize(String(job.title || "Untitled").trim()).slice(0, 180);
  return {
    title: `Expensify job: ${title}`,
    labels: ["expensify-job"],
    body: [
      `**[Open the job on GitHub](${job.html_url})**`,
      "",
      `- Pay: ${price || "not in the title"}`,
      `- Help Wanted added: ${utc(labeledAt)}`,
      `- Proposals so far: ${stats.count}${stats.melvin ? " (MelvinBot posted one)" : ""}`,
      `- Comments: ${job.comments ?? 0}`,
      "",
      "Reproduce it, read the existing proposals, then post one that is",
      "different and correct. Earliest good proposal wins.",
      "",
      `<!-- expensify:${job.number} -->`,
    ].join("\n"),
  };
}

export function formatTelegram(job, labeledAt, stats) {
  const price = priceOf(job.title);
  return [
    `<b>New Expensify job${price ? ` (${price})` : ""}</b>`,
    escapeHtml(String(job.title || "").trim()),
    `Help Wanted ${utc(labeledAt)}, ${stats.count} proposal${stats.count === 1 ? "" : "s"} so far${stats.melvin ? " (incl. MelvinBot)" : ""}`,
    job.html_url,
  ].join("\n");
}

async function github(path, options = {}) {
  const base = process.env.GITHUB_API_URL || "https://api.github.com";
  const res = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub ${options.method || "GET"} ${path}: ${res.status}`);
  }
  return res.status === 204 ? null : res.json();
}

// Expensify issue numbers already alerted, from the markers in this repo.
async function alreadySent(repo) {
  const numbers = new Set();
  for (let page = 1; page <= 10; page++) {
    const issues = await github(
      `/repos/${repo}/issues?state=all&labels=expensify-job&per_page=100&page=${page}`,
    );
    for (const issue of issues) {
      const m = MARKER.exec(issue.body || "");
      if (m) numbers.add(Number(m[1]));
    }
    if (issues.length < 100) break;
  }
  return numbers;
}

// Every event of an issue: busy Expensify issues pass 100 events.
async function allEvents(number) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const events = await github(
      `/repos/${SOURCE}/issues/${number}/events?per_page=100&page=${page}`,
    );
    all.push(...events);
    if (events.length < 100) break;
  }
  return all;
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  // Never print the token: report the status only.
  if (!res.ok) console.warn(`Telegram send failed: ${res.status}`);
  return res.ok;
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !process.env.GITHUB_TOKEN) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  }

  // Recently updated issues with the label: adding a label updates an issue.
  const label = encodeURIComponent(LABEL);
  const issues = await github(
    `/repos/${SOURCE}/issues?labels=${label}&state=open&sort=updated&direction=desc&per_page=50`,
  );
  const sent = await alreadySent(repo);
  const now = new Date();
  let alerted = 0;

  for (const job of openJobs(issues)) {
    if (alerted >= MAX_PER_RUN) break;
    if (sent.has(job.number) || !updatedRecently(job, now)) continue;
    const labeledAt = helpWantedAt(await allEvents(job.number));
    if (!isFresh(labeledAt, now)) continue;
    const comments = await github(
      `/repos/${SOURCE}/issues/${job.number}/comments?per_page=100`,
    );
    const stats = proposalStats(comments);
    // The issue first: it is what stops the next run from alerting again.
    await github(`/repos/${repo}/issues`, {
      method: "POST",
      body: JSON.stringify(formatIssue(job, labeledAt, stats)),
    });
    await sendTelegram(formatTelegram(job, labeledAt, stats));
    alerted++;
    console.log(`Alerted: ${SOURCE}#${job.number}`);
  }
  console.log(`Checked ${issues.length} Help Wanted issues, ${alerted} new.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
