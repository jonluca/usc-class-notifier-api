import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createD1TestClient } from "../../src/server/d1/testing.ts";
import { SchedulerStore, SCHEDULER_LEASE_MS, SCHEDULER_RETENTION_MS, GMAIL_OUTAGE_THRESHOLD_MS } from "./store.ts";

async function fixture() {
  const local = await createD1TestClient();
  const sql = await readFile(new URL("../../prisma/d1/migrations/0003_scheduler.sql", import.meta.url), "utf8");
  for (const statement of sql
    .replace(/^--.*$/gm, "")
    .split(";")
    .filter((value) => value.trim())) {
    await local.native.prepare(statement).run();
  }
  const store = new SchedulerStore(local.executor);
  return {
    ...local,
    store,
    enable: () => local.executor.query("UPDATE SchedulerControl SET enabled = 1 WHERE id = 'scheduler'"),
  };
}

const job = {
  id: "availability:20263:CSCI:1000",
  kind: "availability",
  scope: "availability:20263:CSCI",
  scheduledAt: 1000,
};

test("scheduler is disabled by default and concurrent duplicates claim exactly once", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.store.isEnabled(), false);
    assert.deepEqual(await f.store.claim(job, 1000), { status: "busy" });
    assert.equal((await f.store.health(1000)).counts.total, 0);
    await f.enable();
    const attempts = await Promise.all(Array.from({ length: 8 }, () => f.store.claim(job, 1000)));
    assert.equal(attempts.filter((value) => value.status === "claimed").length, 1);
    assert.equal(attempts.filter((value) => value.status === "busy").length, 7);
    const claimed = attempts.find((value) => value.status === "claimed");
    assert.ok(claimed && claimed.status === "claimed");
    assert.equal(await f.store.complete(job.id, job.scope, claimed.token, { processedWatches: 4 }, 1010), true);
    assert.deepEqual(await f.store.claim(job, 1020), { status: "completed" });
    const health = await f.store.health(1020);
    assert.equal(health.counts.completed, 1);
    assert.equal(health.counts.total, 1);
    assert.equal(health.activeLeases, 0);
    assert.equal(health.kinds[0]?.lastSuccessfulAt, 1010);
    assert.equal(health.kinds[0]?.latest?.attempts, 1);
    assert.deepEqual(health.kinds[0]?.latest?.summary, { processedWatches: 4 });
    assert.equal(JSON.stringify(health).includes(claimed.token), false, "health must not expose attempt tokens");
  } finally {
    await f.dispose();
  }
});

test("distinct overlapping jobs cannot hold the same scope and independent scopes proceed", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const overlap = { ...job, id: "availability:20263:CSCI:2000", scheduledAt: 2000 };
    const outcomes = await Promise.all([f.store.claim(job, 2000), f.store.claim(overlap, 2000)]);
    assert.equal(outcomes.filter((value) => value.status === "claimed").length, 1);
    assert.equal(outcomes.filter((value) => value.status === "busy").length, 1);
    const separate = await f.store.claim({ ...job, id: "other", scope: "availability:20263:EE" }, 2000);
    assert.equal(separate.status, "claimed");
    const health = await f.store.health(2000);
    assert.equal(health.activeLeases, 2);
    assert.equal(health.counts.running, 2);
    assert.equal(health.counts.total, 2, "busy attempts do not create phantom runs");
  } finally {
    await f.dispose();
  }
});

test("expired same-job claims recover with a new token and stale attempts cannot finish or release them", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const first = await f.store.claim(job, 1000);
    assert.equal(first.status, "claimed");
    assert.ok(first.status === "claimed");
    const expired = 1000 + SCHEDULER_LEASE_MS;
    assert.equal(await f.store.complete(job.id, job.scope, first.token, {}, expired), false);
    const dead = await f.store.health(expired);
    assert.equal(dead.counts.deadJobs, 1);
    assert.equal(dead.expiredLeases, 1);
    const replacement = await f.store.claim(job, expired + 1);
    assert.ok(replacement.status === "claimed");
    assert.notEqual(replacement.token, first.token);
    assert.equal(first.attempts, 1);
    assert.equal(replacement.attempts, 2);
    assert.equal(await f.store.complete(job.id, job.scope, first.token, { processedWatches: 999 }, expired + 2), false);
    assert.equal(await f.store.fail(job.id, job.scope, first.token, "source_unavailable", expired + 2), false);
    const running = await f.store.health(expired + 2);
    assert.equal(running.activeLeases, 1);
    assert.equal(running.counts.running, 1);
    assert.equal(running.kinds[0]?.latest?.attempts, 2);
    assert.equal(
      await f.store.complete(job.id, job.scope, replacement.token, { processedWatches: 3 }, expired + 3),
      true,
    );
    assert.equal((await f.store.health(expired + 3)).activeLeases, 0);
  } finally {
    await f.dispose();
  }
});

test("a later scope holder marks an abandoned different job failed without stale cleanup touching its lease", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const first = await f.store.claim(job, 1000);
    assert.ok(first.status === "claimed");
    const now = 1001 + SCHEDULER_LEASE_MS;
    const secondJob = { ...job, id: "next", scheduledAt: now };
    const second = await f.store.claim(secondJob, now);
    assert.ok(second.status === "claimed");
    const old = await f.executor.query<{ status: string; errorCode: string }>(
      "SELECT status, errorCode FROM SchedulerRun WHERE id = ?",
      [job.id],
    );
    assert.deepEqual(old, [{ status: "failed", errorCode: "lease_expired" }]);
    assert.equal(await f.store.fail(job.id, job.scope, first.token, "late_failure", now + 1), false);
    assert.equal((await f.store.health(now + 1)).activeLeases, 1);
    assert.equal(await f.store.complete(secondJob.id, secondJob.scope, second.token, {}, now + 2), true);
  } finally {
    await f.dispose();
  }
});

test("failed runs release their own lease and retry the same identity with an incremented attempt", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const first = await f.store.claim(job, 1000);
    assert.ok(first.status === "claimed");
    assert.equal(await f.store.fail(job.id, job.scope, first.token, "source_timeout", 1001), true);
    assert.equal((await f.store.health(1001)).activeLeases, 0);
    const next = await f.store.claim(job, 1002);
    assert.ok(next.status === "claimed");
    assert.notEqual(first.token, next.token);
    assert.equal(await f.store.complete(job.id, job.scope, next.token, { changedSections: 0 }, 1003), true);
    assert.deepEqual(
      await f.store.claim({ ...job, scope: "different" }, 1004),
      { status: "busy" },
      "run IDs cannot be rebound to another identity",
    );
    const health = await f.store.health(1004);
    assert.equal(health.kinds[0]?.latest?.attempts, 2);
    assert.equal(health.kinds[0]?.latest?.errorCode, null);
    assert.equal(health.activeLeases, 0);
  } finally {
    await f.dispose();
  }
});

test("pruning keeps fourteen days and all active leases, while cleaning old dead runs", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const first = await f.store.claim(job, 1000);
    assert.ok(first.status === "claimed");
    assert.equal(await f.store.complete(job.id, job.scope, first.token, {}, 1001), true);
    const dead = { ...job, id: "dead", scope: "dead" };
    assert.equal((await f.store.claim(dead, 1000)).status, "claimed");
    const now = SCHEDULER_RETENTION_MS + 10_000;
    const active = { ...job, id: "active", scope: "active" };
    assert.equal((await f.store.claim(active, now)).status, "claimed");
    const recent = { ...job, id: "recent", scope: "recent", scheduledAt: now - 100 };
    const recentClaim = await f.store.claim(recent, now);
    assert.ok(recentClaim.status === "claimed");
    await f.store.complete(recent.id, recent.scope, recentClaim.token, {}, now + 1);
    await assert.rejects(f.store.prune(now, now + 1), /14 days/);
    assert.equal(await f.store.prune(now - SCHEDULER_RETENTION_MS, now + 1), 2);
    const health = await f.store.health(now + 1);
    assert.equal(health.counts.total, 2);
    assert.equal(health.counts.running, 1);
    assert.equal(health.counts.completed, 1);
    assert.equal(health.expiredLeases, 0);
    assert.equal(health.activeLeases, 1);
  } finally {
    await f.dispose();
  }
});

async function recordGmail(
  store: SchedulerStore,
  id: string,
  scheduledAt: number,
  result: "exhausted" | "full" | "partial",
  finishedAt = scheduledAt,
) {
  const task = { kind: "gmail", scope: "gmail", id, scheduledAt };
  const attempts = result === "exhausted" ? 3 : 1;
  for (let i = 0; i < attempts; i++) {
    const claim = await store.claim(task, finishedAt);
    assert.ok(claim.status === "claimed");
    if (result === "exhausted") {
      assert.ok(await store.fail(id, task.scope, claim.token, "gmail_page_timeout", finishedAt));
    } else {
      assert.ok(await store.complete(id, task.scope, claim.token, { hasMore: result === "partial" }, finishedAt));
    }
  }
}

test("alert reservation requires an exhausted, owned Gmail failure and survives uncertain sends", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const now = 1000 + GMAIL_OUTAGE_THRESHOLD_MS;
    await recordGmail(f.store, "last-full-scan", 1000, "full");
    const gmail = { id: "gmail-retries", kind: "gmail", scope: "gmail", scheduledAt: now };
    for (const attempt of [1, 2, 3]) {
      const claim = await f.store.claim(gmail, now);
      assert.ok(claim.status === "claimed");
      assert.equal(claim.attempts, attempt);
      assert.equal(await f.store.claimAlert(gmail.id, now), false, "running attempts cannot alert");
      await f.store.fail(gmail.id, gmail.scope, claim.token, "gmail_page_timeout", now);
      if (attempt < 3) {
        assert.equal(await f.store.claimAlert(gmail.id, now), false, "retries must finish before alerting");
      }
    }
    const reservations = await Promise.all(Array.from({ length: 8 }, () => f.store.claimAlert(gmail.id, now)));
    assert.equal(reservations.filter(Boolean).length, 1);
    assert.equal(await f.store.claimAlert(gmail.id, now + GMAIL_OUTAGE_THRESHOLD_MS), false);
    assert.deepEqual((await f.store.health(now)).kinds[0]?.latest.summary, { alertReservedAt: now });

    for (let i = 0; i < 3; i++) {
      const claim = await f.store.claim(job, now);
      assert.ok(claim.status === "claimed");
      await f.store.fail(job.id, job.scope, claim.token, "job_failed", now);
    }
    assert.equal(await f.store.claimAlert(job.id, now), false);
    assert.equal(await f.store.claimAlert("missing-run", now), false);
  } finally {
    await f.dispose();
  }
});

test("cold start measures the outage from observed failures and reserves once across jobs", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const now = 100_000_000;
    const threshold = GMAIL_OUTAGE_THRESHOLD_MS;
    await recordGmail(f.store, "backlogged", now - threshold * 2, "exhausted", now);
    assert.equal(await f.store.claimAlert("backlogged", now), false, "backlog age is not observed downtime");
    await recordGmail(f.store, "recent", now + threshold - 1, "exhausted");
    assert.equal(await f.store.claimAlert("recent", now + threshold - 1), false);
    await recordGmail(f.store, "first-eligible", now + threshold, "exhausted");
    await recordGmail(f.store, "also-eligible", now + threshold + 1, "exhausted");
    const reservations = await Promise.all([
      f.store.claimAlert("first-eligible", now + threshold + 1),
      f.store.claimAlert("also-eligible", now + threshold + 1),
    ]);
    assert.equal(reservations.filter(Boolean).length, 1);
  } finally {
    await f.dispose();
  }
});

test("isolated and superseded failures stay quiet, and only a full scan re-arms outage alerts", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const hour = GMAIL_OUTAGE_THRESHOLD_MS;
    await recordGmail(f.store, "full", 1000, "full");
    await recordGmail(f.store, "isolated", 2000, "exhausted");
    assert.equal(await f.store.claimAlert("isolated", 2000), false);
    await recordGmail(f.store, "partial", hour, "partial");
    await recordGmail(f.store, "outage", hour + 1000, "exhausted");
    assert.equal(await f.store.claimAlert("outage", hour + 1000), true);
    await recordGmail(f.store, "partial-again", 2 * hour, "partial");
    await recordGmail(f.store, "same-outage", 2 * hour + 1000, "exhausted");
    assert.equal(await f.store.claimAlert("same-outage", 2 * hour + 1000), false);
    await recordGmail(f.store, "recovery", 3 * hour, "full");
    await recordGmail(f.store, "superseded", 2 * hour, "exhausted", 4 * hour);
    assert.equal(await f.store.claimAlert("superseded", 4 * hour), false);
    await recordGmail(f.store, "new-outage", 4 * hour, "exhausted");
    assert.equal(await f.store.claimAlert("new-outage", 4 * hour), true);
  } finally {
    await f.dispose();
  }
});

test("outage reservation survives run retention until a newer full scan", async () => {
  const f = await fixture();
  try {
    await f.enable();
    const hour = GMAIL_OUTAGE_THRESHOLD_MS;
    await recordGmail(f.store, "last-full", hour, "full");
    await recordGmail(f.store, "outage", 2 * hour, "exhausted");
    assert.equal(await f.store.claimAlert("outage", 2 * hour), true);
    await recordGmail(f.store, "old-partial", 3 * hour, "partial");
    const now = SCHEDULER_RETENTION_MS + 4 * hour;
    assert.equal(await f.store.prune(now - SCHEDULER_RETENTION_MS, now), 1);
    await recordGmail(f.store, "still-down", now, "exhausted");
    assert.equal(await f.store.claimAlert("still-down", now), false);
    await recordGmail(f.store, "recovered", now + 1, "full");
    await recordGmail(f.store, "down-again", now + hour + 1, "exhausted");
    assert.equal(await f.store.claimAlert("down-again", now + hour + 1), true);
    assert.equal(await f.store.prune(now - SCHEDULER_RETENTION_MS, now + hour + 1), 2);
  } finally {
    await f.dispose();
  }
});
