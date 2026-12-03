import "./test-guard";
import assert from "node:assert/strict";
import { inArray, like } from "drizzle-orm";

// The panel's read of GitHub's stored deliveries: each repo's default-branch head and every PR,
// factory-opened or not, newest by GitHub's own clock even when deliveries arrive out of order.

const { db } = await import("../db/client");
const { jobs, webhookDeliveries } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { forRepo, pullRequestState, readMainHeads, readPullRequests } = await import("../lib/github-activity");

const stamp = Date.now() % 1_000_000;
const REPO = `example/Activity-${stamp}`;
const prefix = `github:activity-regress-${stamp}-`;
let n = 0;
const received = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

async function deliver(event: string, payload: object, minute: number) {
  await db.insert(webhookDeliveries).values({ delivery_id: `${prefix}${n++}`, source: "github", event, received_at: received(minute), payload });
}
const repository = (pushedAt?: number) => ({ full_name: REPO, default_branch: "main", ...(pushedAt !== undefined && { pushed_at: pushedAt }) });
const push = (ref: string, after: string, pushedAt: number, minute: number, extra: object = {}) =>
  deliver("push", { ref, after, repository: repository(pushedAt), ...extra }, minute);
const pr = (number: number, action: string, state: "open" | "closed", updatedAt: string, minute: number, merged = false) =>
  deliver(
    "pull_request",
    {
      action,
      repository: repository(),
      pull_request: {
        number,
        html_url: `https://github.com/${REPO}/pull/${number}`,
        title: `PR ${number}`,
        user: { login: "someone" },
        state,
        updated_at: updatedAt,
        merged_at: merged ? updatedAt : null,
        merge_commit_sha: merged ? `merge${number}` : null,
      },
    },
    minute,
  );

const job = jobId("linear", `activity-regress-${stamp}`);
try {
  assert.equal(pullRequestState(true, false), "open");
  assert.equal(pullRequestState(false, true), "merged");
  assert.equal(pullRequestState(false, false), "closed");

  // Heads: the newest push to the default branch by pushed_at; other branches and deletions don't count.
  await push("refs/heads/main", "aaa", 1_000, 1);
  await push("refs/heads/main", "ccc", 3_000, 2);
  await push("refs/heads/main", "bbb", 2_000, 3); // a late redelivery of an older push
  await push("refs/heads/feature", "fff", 9_000, 4);
  await push("refs/heads/main", "0000000", 9_500, 5, { deleted: true });
  const heads = forRepo(await readMainHeads(db), REPO.toLowerCase());
  assert.equal(heads.length, 1, "one head per repo, matched whatever the casing");
  assert.equal(heads[0]!.sha, "ccc", "the newest push by GitHub's clock, not the last to arrive");
  assert.equal(heads[0]!.branch, "main");
  assert.equal(heads[0]!.at.getTime(), 3_000_000, "its time is when GitHub says it was pushed");

  // PRs: the newest state by updated_at, even when "opened" arrives after "closed".
  await pr(1, "closed", "closed", "2026-01-01T00:10:00Z", 20, true);
  await pr(1, "opened", "open", "2026-01-01T00:05:00Z", 21);
  await pr(2, "opened", "open", "2026-01-01T00:30:00Z", 22);
  await pr(3, "closed", "closed", "2026-01-01T00:40:00Z", 23);
  await db.insert(jobs).values(linearJob(`activity-regress-${stamp}`, `ACT-${stamp}`, { repo: REPO, pr_url: `https://github.com/${REPO}/pull/2`, stage: "pr" }));

  const all = forRepo(await readPullRequests(db, { limit: 500 }), REPO);
  assert.deepEqual(
    all.map((p) => [p.number, p.state, p.factory]),
    [
      [3, "closed", false],
      [2, "open", true],
      [1, "merged", false],
    ],
    "newest first, one row per PR, the factory's own flagged",
  );
  assert.equal(all.find((p) => p.number === 1)?.mergeSha, "merge1");
  assert.equal(all.find((p) => p.number === 3)?.mergeSha, null, "a closed PR has no merge commit");
  assert.equal(all.find((p) => p.number === 1)?.author, "someone");

  const outside = forRepo(await readPullRequests(db, { limit: 500, outsideOnly: true }), REPO);
  assert.deepEqual(outside.map((p) => p.number), [3, 1], "Other activity lists only PRs no factory job opened");

  console.log("github activity regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(webhookDeliveries).where(like(webhookDeliveries.delivery_id, `${prefix}%`));
  await db.delete(jobs).where(inArray(jobs.id, [job]));
  process.exit(process.exitCode ?? 0);
}
