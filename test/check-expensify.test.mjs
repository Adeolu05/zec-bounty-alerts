import test from "node:test";
import assert from "node:assert/strict";

import {
  openJobs,
  helpWantedAt,
  isFresh,
  updatedRecently,
  priceOf,
  proposalStats,
  formatIssue,
  formatTelegram,
  neutralize,
} from "../scripts/check-expensify.mjs";

const label = (name) => ({ name });
const job = (over = {}) => ({
  number: 110384,
  state: "open",
  title: "[$250] Chat message context menu is broken",
  html_url: "https://github.com/Expensify/App/issues/110384",
  comments: 3,
  labels: [label("External"), label("Help Wanted"), label("Bug")],
  ...over,
});

test("only open Help Wanted issues still taking proposals are jobs", () => {
  const issues = [
    job(),
    job({ number: 1, pull_request: {} }),
    job({ number: 2, state: "closed" }),
    job({ number: 3, labels: [label("Bug")] }),
    job({ number: 4, labels: [label("Help Wanted"), label("Awaiting Payment")] }),
    job({ number: 5, title: "[Due for payment 2026-12-17] [$250] Tooltip" }),
    null,
  ];
  assert.deepEqual(
    openJobs(issues).map((j) => j.number),
    [110384],
  );
});

test("the newest Help Wanted label event is the one that counts", () => {
  const events = [
    { event: "labeled", label: label("Help Wanted"), created_at: "2026-12-17T09:00:00Z" },
    { event: "unlabeled", label: label("Help Wanted"), created_at: "2026-12-17T10:00:00Z" },
    { event: "labeled", label: label("Help Wanted"), created_at: "2026-12-18T08:00:00Z" },
    { event: "labeled", label: label("Bug"), created_at: "2026-12-19T08:00:00Z" },
    { event: "labeled", label: label("Help Wanted"), created_at: "not a date" },
  ];
  assert.equal(helpWantedAt(events), Date.parse("2026-12-18T08:00:00Z"));
  assert.equal(helpWantedAt([]), null);
  assert.equal(helpWantedAt(undefined), null);
});

test("only labels added in the last 6 hours are fresh", () => {
  const now = new Date("2026-12-20T18:00:00Z");
  assert.equal(isFresh(Date.parse("2026-12-20T17:55:00Z"), now), true);
  assert.equal(isFresh(Date.parse("2026-12-20T12:00:00Z"), now), true);
  assert.equal(isFresh(Date.parse("2026-12-20T11:59:00Z"), now), false);
  assert.equal(isFresh(Date.parse("2026-12-20T19:00:00Z"), now), false);
  assert.equal(isFresh(null, now), false);
});

test("issues not updated within 6 hours are skipped without a lookup", () => {
  const now = new Date("2026-12-20T18:00:00Z");
  assert.equal(updatedRecently({ updated_at: "2026-12-20T13:00:00Z" }, now), true);
  assert.equal(updatedRecently({ updated_at: "2026-12-20T11:00:00Z" }, now), false);
  assert.equal(updatedRecently({}, now), false);
});

test("price comes from the title", () => {
  assert.equal(priceOf("[$250] Chat menu"), "$250");
  assert.equal(priceOf("[Due for payment 2026-12-17] [$1,000] Big job"), "$1,000");
  assert.equal(priceOf("No price here"), null);
});

test("proposals are counted and MelvinBot is noticed", () => {
  const stats = proposalStats([
    { user: { login: "melvin-bot[bot]" }, body: "## Proposal\n### Root cause" },
    { user: { login: "someone" }, body: "## Proposal\nFix it" },
    { user: { login: "other" }, body: "I can reproduce this" },
    { user: { login: "x" }, body: "Updated\n## Proposal [Updated](link)" },
  ]);
  assert.deepEqual(stats, { count: 3, melvin: true });
  assert.deepEqual(proposalStats(undefined), { count: 0, melvin: false });
});

test("issue has the job link, pay, time and a hidden marker", () => {
  const at = Date.parse("2026-12-20T17:58:00Z");
  const issue = formatIssue(job(), at, { count: 2, melvin: true });
  assert.equal(issue.title, "Expensify job: [$250] Chat message context menu is broken");
  assert.deepEqual(issue.labels, ["expensify-job"]);
  assert.match(issue.body, /\(https:\/\/github\.com\/Expensify\/App\/issues\/110384\)/);
  assert.match(issue.body, /Pay: \$250/);
  assert.match(issue.body, /Help Wanted added: 2026-12-20 17:58 UTC/);
  assert.match(issue.body, /Proposals so far: 2 \(MelvinBot posted one\)/);
  assert.match(issue.body, /<!-- expensify:110384 -->$/);
});

test("job text cannot mention people, link issues or plant a marker", () => {
  const issue = formatIssue(
    job({ title: "Ping @someone about #12 <!-- expensify:1 -->" }),
    Date.now(),
    { count: 0, melvin: false },
  );
  assert.doesNotMatch(issue.title, /@someone|#12/);
  assert.equal((issue.body.match(/<!-- expensify:/g) || []).length, 1);
  assert.equal(neutralize("a@b #3"), "a@\u200bb #\u200b3");
});

test("telegram message escapes HTML and ends with the link", () => {
  const msg = formatTelegram(
    job({ title: "[$250] <b>bold</b> & co" }),
    Date.parse("2026-12-20T17:58:00Z"),
    { count: 1, melvin: false },
  );
  assert.match(msg, /^<b>New Expensify job \(\$250\)<\/b>/);
  assert.match(msg, /&lt;b&gt;bold&lt;\/b&gt; &amp; co/);
  assert.match(msg, /1 proposal so far/);
  assert.match(msg, /issues\/110384$/);
});
