import { join } from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import type * as schema from "../../db/schema";
import { jobs, repoSettings, type RepoSettingsRow } from "../../db/schema";
import { loadConfig } from "../config";
import type { Stage } from "../events";
import { attemptBranch, jobKey } from "../factory";
import { GITHUB_API, GitHubError, installationRequest, installationTokens, type RepoName, type RepoRequest } from "../github/app";
import { repoImage } from "../onboarding";
import { repoName } from "../repo-name";
import { forbidInTest } from "../test-mode";
import { OVERRIDE_GROUPS, type SourceOverrides } from "../ticket-overrides";
import type { IntentDraft } from "../webhooks";
import { ATTACHMENTS_DIR, localizeImages } from "./images";
import { jobId, SOURCE_SHAPES, type JobId, type SourceStateDraftOf, type WritebackOf } from "./shapes";
import { SourceGoneError, type Job as AnyJob, type FileDraft, type JobDraft, type LabelGroupSpec, type Reply, type ResumePlan, type SourceAdapter } from "./types";

// GitHub Issues as a job source. An open issue with the factory label in a registered, onboarded
// repo is work to claim; the factory reports back with a stage:<stage> label and comments posted
// as the GitHub App. GitHub lets nobody choose a comment's id, so each factory comment carries a
// hidden marker naming its key, and a comment whose marker is already on the issue is not posted
// again. Keys are the repo's key prefix and the issue number (CMP-42), else GH-<repo name>-<n>.

type Job = AnyJob<"github">;
type Writeback = WritebackOf<"github">;
type Issue = z.infer<typeof issueSchema>;

const FAILED_LABEL = "factory-failed";
const STAGE_PREFIX = "stage:";
const CLAIMED = "claimed";
/** The stop details that need no second look: the issue is not in its repository any more. */
const GONE = "the issue was deleted or transferred on GitHub";
const CLOSED = "the issue was closed on GitHub";
const READY_PAGES = 3;
const COMMENT_PAGES = 10;
const LABEL_COLOR = "95a2b3";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const stageLabel = (stage: string) => `${STAGE_PREFIX}${stage}`;
const isStageLabel = (name: string) => name.toLowerCase().startsWith(STAGE_PREFIX);
/** A Linear label group's child as a GitHub label, which has no groups: `Runs on: Cloud`. */
const groupLabel = (group: string, child: string) => `${group}: ${child}`;

const MARK = "<!-- instelit:";
const marker = (key: string) => `${MARK}${key.replace(/[^\w:.,@/+=-]/g, "_")} -->`;
const stripMarkers = (body: string) => body.replace(/\s*<!-- instelit:[^>]*-->/g, "").trim();
const ANSWER_MARK = `${MARK}answer:`;
const stageKey = (eventId: string) => `stage:${eventId}`;

const issueSchema = z.object({
  id: z.number().int(),
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  state: z.string(),
  state_reason: z.string().nullish(),
  labels: z.array(z.object({ name: z.string() })).transform((labels) => labels.map((l) => l.name)),
  assignees: z.array(z.object({ login: z.string() })).nullish(),
  pull_request: z.unknown().optional(),
  repository_url: z.string().optional(),
});

const commentSchema = z.object({
  id: z.number().int(),
  body: z.string().nullish(),
  created_at: z.string(),
  user: z.object({ login: z.string(), type: z.string() }).nullable(),
});

/** A comment as the resume planner reads it; `bot` is any App or bot account, the factory's own among them. */
export type IssueComment = { id: string; body: string; createdAt: string; bot: boolean };

const asComment = (c: z.infer<typeof commentSchema>): IssueComment => ({
  id: String(c.id),
  body: c.body ?? "",
  createdAt: c.created_at,
  bot: c.user?.type === "Bot" || (c.user?.login.endsWith("[bot]") ?? false),
});

/** The key of a repo's issue: its prefix and number, else GH, the repo's name and number. One that is no job key is offered anyway, and the claim reports it. */
export function issueKey(repo: string, prefix: string | null | undefined, number: number) {
  try {
    return prefix ? jobKey(prefix, number) : jobKey("GH", number, repoName(repo));
  } catch {
    return `GH-${repoName(repo)}-${number}`;
  }
}

/** A repo the factory takes issues from: enabled, and onboarded or registered before onboarding existed. */
const takesIssues = (row: RepoSettingsRow) => row.enabled && repoImage(row, null).kind !== "blocked";

type WaitingJob = Pick<Job, "stage_event_id" | "question" | "delivered_reply_ids">;

/**
 * Decides what a waiting issue needs from what GitHub shows. Replies are the comments after the
 * question comment from people, and the panel's answers, which the App posts with an answer
 * marker, that no earlier resume delivered.
 */
export function planGithubResume(job: WaitingJob, issue: { state: string; comments: readonly IssueComment[] }): ResumePlan {
  if (issue.state === "closed") return { kind: "close", state: "closed" };
  if (!job.stage_event_id) return { kind: "wait" };
  const question = marker(stageKey(job.stage_event_id));
  const ordered = [...issue.comments].sort((a, b) => Number(a.id) - Number(b.id));
  const at = ordered.findIndex((c) => c.bot && c.body.includes(question));
  if (at < 0) return { kind: "wait" };
  const delivered = new Set(job.delivered_reply_ids);
  const replies: Reply[] = ordered
    .slice(at + 1)
    .filter((c) => (c.bot ? c.body.includes(ANSWER_MARK) : !c.body.includes(MARK)) && !delivered.has(c.id))
    .map((c) => ({ id: c.id, body: stripMarkers(c.body), createdAt: c.createdAt }));
  if (replies.length === 0) return { kind: "wait" };
  return {
    kind: "resume",
    question: job.question ?? stripMarkers(ordered[at]!.body),
    replies,
    answer: replies.map((r) => r.body.trim()).join("\n\n"),
  };
}

/** Why GitHub says a claimed issue should stop, or undefined while it is still the factory's. */
function stopReason(issue: Issue | null, label: string, stage: Stage) {
  if (!issue) return GONE;
  if (issue.state === "closed") {
    // Merging the job's PR closes the issue through its `Closes #n` line; the PR check moves the job to merged.
    if (stage === "pr" && issue.state_reason === "completed") return undefined;
    return CLOSED;
  }
  if (!issue.labels.some((l) => same(l, label))) return `the ${label} label was removed on GitHub`;
  return undefined;
}

/** Harness and Runs on labels named `<Group>: <child>`; the repository is always the issue's own. */
export function githubOverrides(state: SourceStateDraftOf<"github">): SourceOverrides {
  const inGroup = (group: string) =>
    state.labels.flatMap((name) => {
      const at = name.indexOf(": ");
      return at > 0 && same(name.slice(0, at).trim(), group) ? [name.slice(at + 2).trim()] : [];
    });
  return { harness: inGroup(OVERRIDE_GROUPS.harness), runsOn: inGroup(OVERRIDE_GROUPS.runsOn), repository: [state.repo] };
}

const deliverySchema = z.object({
  action: z.string(),
  issue: z.object({
    id: z.number().int(),
    state: z.string().optional(),
    labels: z.array(z.object({ name: z.string() })).default([]),
    pull_request: z.unknown().optional(),
  }),
  label: z.object({ name: z.string() }).optional(),
  comment: z.object({ user: z.object({ login: z.string(), type: z.string() }).nullable() }).optional(),
});

/**
 * What an `issues` or `issue_comment` delivery to the App means: the factory label added to an open
 * issue claims, the label removed or the issue closed, deleted or transferred stops, and a person's
 * comment on an issue with the label may answer a question. Anything else, or a payload of another
 * shape, means nothing.
 */
export function githubIssueIntent(event: string, body: unknown, env: Readonly<Record<string, string | undefined>>): IntentDraft | null {
  if (event !== "issues" && event !== "issue_comment") return null;
  const parsed = deliverySchema.safeParse(body);
  if (!parsed.success || parsed.data.issue.pull_request !== undefined) return null;
  const { action, issue, label, comment } = parsed.data;
  const factory = env.FACTORY_LABEL ?? "factory";
  const labeled = issue.labels.some((l) => same(l.name, factory));
  const base = { jobId: jobId("github", String(issue.id)) };
  if (event === "issue_comment") {
    const user = comment?.user;
    if (action !== "created" || !user || user.type === "Bot" || user.login.endsWith("[bot]")) return null;
    return labeled ? { kind: "answer", ...base } : null;
  }
  switch (action) {
    case "labeled":
      return same(label?.name ?? "", factory) && issue.state === "open" ? { kind: "claim", ...base } : null;
    case "reopened":
      return labeled ? { kind: "claim", ...base } : null;
    case "unlabeled":
      return same(label?.name ?? "", factory) ? { kind: "stop", ...base, detail: `the ${factory} label was removed on GitHub` } : null;
    case "closed":
      return { kind: "stop", ...base, detail: CLOSED };
    case "deleted":
    case "transferred":
      return { kind: "stop", ...base, detail: GONE };
    default:
      return null;
  }
}

/** What the factory says on the issue when the job enters a stage. */
function stageComment(job: Job, stage: Stage, label: string) {
  switch (stage) {
    case "pr":
      return [
        `Instelit has a pull request ready for review: ${job.pr_url}`,
        job.stage_summary ?? "",
        job.merge_assessment?.assumptions.length ? `**Assumptions I made**\n\n${job.merge_assessment.assumptions.map((a) => `- ${a}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    case "waiting":
      return `Instelit stopped and needs an answer before it can continue:\n\n${job.question ?? job.stage_summary}`;
    case "failed":
      return `Instelit gave up on this issue (attempt ${job.attempt}): ${job.stage_summary}\n\nAdd the \`${label}\` label again to retry.`;
    case "merged":
      return `Instelit's pull request was merged: ${job.pr_url}`;
    case "queued":
      return `Instelit is back on this issue: ${job.stage_summary}`;
    default:
      return `Instelit is ${stage === "triage" ? "triaging" : stage}: ${job.stage_summary}`;
  }
}

/** Where a claimed job's issue is, by its source id or key, and the job's stage. */
export type GithubJobs = {
  find(by: { externalId: string } | { key: string }): Promise<{ writeback: Writeback; stage: Stage } | undefined>;
  /** Records the stage the factory's stage label names; `at` also marks the job updated, as an announced claim does. */
  recordStage(id: JobId<"github">, stage: string, at?: Date): Promise<void>;
};

export type GithubDeps = {
  request: RepoRequest;
  /** The installation token for a repo, for an image GitHub serves behind it. */
  token: (repo: RepoName) => Promise<string>;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  registry: () => Promise<readonly RepoSettingsRow[]>;
  jobs: GithubJobs;
  /** The factory label: an open issue with it is work to claim. */
  label: string;
  attachmentsDir: string;
};

// Markdown images on GitHub's upload hosts; the private ones are served only to the issue's readers.
const IMAGE_HOST = String.raw`https:\/\/(?:github\.com\/user-attachments\/assets\/|user-images\.githubusercontent\.com\/|private-user-images\.githubusercontent\.com\/)`;
const GITHUB_IMAGE = new RegExp(String.raw`!\[([^\]]*)\]\((${IMAGE_HOST}[^\s)]+)\)`, "g");
const ON_IMAGE_HOST = new RegExp(`^${IMAGE_HOST}`);
const RENDERED_IMAGE = /<img\b[^>]*?\ssrc="([^"]+)"/g;

export function createGithubAdapter(load: () => GithubDeps | Promise<GithubDeps>) {
  let loaded: GithubDeps | undefined;
  const deps = async () => (loaded ??= await load());
  const at = (wb: Pick<Writeback, "repo">) => wb.repo as RepoName;

  /** The issue, or null when it is deleted or was transferred out of its repository. */
  async function readIssue(d: GithubDeps, wb: Pick<Writeback, "repo" | "number">, accept?: string): Promise<Issue | null> {
    const { status, json } = await d.request(at(wb), "GET", `/repos/${wb.repo}/issues/${wb.number}`, { allow: [404, 410], ...(accept && { accept }) });
    if (status === 404 || status === 410) return null;
    const issue = issueSchema.parse(json);
    // GitHub redirects a transferred issue to its new repository.
    if (issue.repository_url && !issue.repository_url.toLowerCase().endsWith(`/repos/${wb.repo.toLowerCase()}`)) return null;
    return issue;
  }

  async function issueOrGone(d: GithubDeps, wb: Writeback) {
    const issue = await readIssue(d, wb);
    if (!issue) throw new SourceGoneError(`GitHub issue ${wb.repo}#${wb.number} was deleted or transferred`);
    return issue;
  }

  async function comments(d: GithubDeps, wb: Writeback) {
    const all: IssueComment[] = [];
    for (let page = 1; page <= COMMENT_PAGES; page++) {
      const { json } = await d.request(at(wb), "GET", `/repos/${wb.repo}/issues/${wb.number}/comments?per_page=100&page=${page}`);
      const batch = z.array(commentSchema).parse(json);
      all.push(...batch.map(asComment));
      if (batch.length < 100) break;
    }
    return all;
  }

  /** Posts a comment under `key` unless an App comment on the issue already carries its marker. */
  async function postComment(d: GithubDeps, wb: Writeback, key: string, body: string) {
    const mark = marker(key);
    if ((await comments(d, wb)).some((c) => c.bot && c.body.includes(mark))) return;
    await d.request(at(wb), "POST", `/repos/${wb.repo}/issues/${wb.number}/comments`, { body: { body: `${body}\n\n${mark}` } });
  }

  /** Creates a repo label; false when the repo has it already. */
  async function createLabel(d: GithubDeps, repo: string, name: string) {
    const { status, json } = await d.request(repo as RepoName, "POST", `/repos/${repo}/labels`, { body: { name, color: LABEL_COLOR }, allow: [422] });
    if (status !== 422) return true;
    const codes = z.object({ errors: z.array(z.object({ code: z.string() })) }).safeParse(json).data?.errors.map((e) => e.code) ?? [];
    if (codes.includes("already_exists")) return false;
    throw new GitHubError(`GitHub could not create the label "${name}" in ${repo}: ${codes.join(", ") || "422"}`, 422);
  }

  /** Adds the labels the issue lacks and removes the ones `drop` picks, leaving every other label as it is. */
  async function editLabels(d: GithubDeps, wb: Writeback, current: readonly string[], change: { add: string[]; drop: (name: string) => boolean }) {
    for (const name of current.filter(change.drop)) {
      await d.request(at(wb), "DELETE", `/repos/${wb.repo}/issues/${wb.number}/labels/${encodeURIComponent(name)}`, { allow: [404] });
    }
    const add = change.add.filter((name) => !current.some((l) => same(l, name)));
    if (add.length === 0) return;
    const path = `/repos/${wb.repo}/issues/${wb.number}/labels`;
    try {
      await d.request(at(wb), "POST", path, { body: { labels: add } });
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 422)) throw error;
      for (const name of add) await createLabel(d, wb.repo, name);
      await d.request(at(wb), "POST", path, { body: { labels: add } });
    }
  }

  const setState = (d: GithubDeps, wb: Writeback, body: { state: "open" | "closed"; state_reason?: string }) =>
    d.request(at(wb), "PATCH", `/repos/${wb.repo}/issues/${wb.number}`, { body });

  async function openLabeled(d: GithubDeps, repo: string) {
    const issues: Issue[] = [];
    for (let page = 1; page <= READY_PAGES; page++) {
      const query = new URLSearchParams({ state: "open", labels: d.label, per_page: "100", page: String(page) });
      const batch = z.array(issueSchema).parse((await d.request(repo as RepoName, "GET", `/repos/${repo}/issues?${query}`)).json);
      issues.push(...batch);
      if (batch.length < 100) break;
    }
    return issues;
  }

  /**
   * GitHub serves a private repo's images through short-lived signed URLs, which only the rendered
   * body names. The i-th image on GitHub's hosts in the issue's markdown is the i-th in its HTML;
   * when the counts differ, no image is paired and each is fetched with the installation token.
   */
  async function signedImages(d: GithubDeps, wb: Writeback) {
    const issue = await readIssue(d, wb, "application/vnd.github.full+json").catch(() => null);
    if (!issue?.body || !issue.body_html) return new Map<string, string>();
    const originals = [...issue.body.matchAll(GITHUB_IMAGE)].map((m) => m[2]!);
    const rendered = [...issue.body_html.matchAll(RENDERED_IMAGE)].map((m) => m[1]!.replaceAll("&amp;", "&")).filter((url) => ON_IMAGE_HOST.test(url));
    return originals.length === rendered.length ? new Map(originals.map((url, i) => [url, rendered[i]!])) : new Map<string, string>();
  }

  const adapter = {
    source: "github" as const,

    async ready() {
      const d = await deps();
      const drafts: JobDraft<"github">[] = [];
      const repos = (await d.registry()).filter(takesIssues);
      const failures: string[] = [];
      for (const row of repos) {
        let issues: Issue[];
        try {
          issues = await openLabeled(d, row.repo);
        } catch (error) {
          failures.push(`${row.repo}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        for (const issue of issues) {
          if (issue.pull_request !== undefined || issue.labels.some(isStageLabel)) continue;
          drafts.push({
            externalId: String(issue.id),
            key: issueKey(row.repo, row.key_prefix, issue.number),
            title: issue.title,
            url: issue.html_url,
            description: (issue.body && stripMarkers(issue.body)) || null,
            writeback: { kind: "github", repo: row.repo, number: issue.number, issueId: issue.id },
            sourceState: { repo: row.repo, state: issue.state, labels: issue.labels, stage: null },
            assignee: issue.assignees?.[0] ? { githubLogin: issue.assignees[0].login, name: null } : null,
          });
        }
      }
      // A repo the App cannot read must not hold back the others; with none readable, the claim reports why.
      if (failures.length > 0 && failures.length === repos.length) throw new Error(`could not list issues in ${failures.join("; ")}`);
      for (const failure of failures) console.log(JSON.stringify({ at: new Date().toISOString(), event: "github:issues-unreadable", detail: failure }));
      return drafts;
    },

    async announceClaim(job: Job) {
      if (job.source_state.stage) return;
      const d = await deps();
      const issue = await issueOrGone(d, job.writeback);
      const claimed = stageLabel(CLAIMED);
      await editLabels(d, job.writeback, issue.labels, {
        add: [claimed],
        drop: (name) => (isStageLabel(name) && !same(name, claimed)) || (job.attempt > 1 && same(name, FAILED_LABEL)),
      });
      await postComment(
        d,
        job.writeback,
        job.attempt > 1 ? `claim:${job.attempt}` : "claim",
        job.attempt > 1 ? `Picked up by Instelit again (attempt ${job.attempt}, branch ${attemptBranch(job.key, job.attempt)}).` : "Picked up by Instelit.",
      );
      await d.jobs.recordStage(job.id, CLAIMED, new Date());
    },

    async writeBack(job: Job, { stage, eventId }: { stage: Stage; eventId: string }) {
      // A wait for the harness's usage limit asks nobody anything; the runner resumes it.
      if (stage === "waiting" && job.usage_limit?.eventId === eventId) return false;
      const d = await deps();
      try {
        const issue = await issueOrGone(d, job.writeback);
        if (stage === "failed") {
          // Off the factory's intake, so the runner does not pick it up again in a loop; adding the label again retries it.
          await editLabels(d, job.writeback, issue.labels, { add: [FAILED_LABEL], drop: (name) => isStageLabel(name) || same(name, d.label) });
        } else {
          const label = stageLabel(stage);
          // A failed job that a late PR brought back is the factory's again, or the stop check would end it; a no-op for any other PR.
          const back = stage === "pr";
          await editLabels(d, job.writeback, issue.labels, {
            add: back ? [label, d.label] : [label],
            drop: (name) => (isStageLabel(name) && !same(name, label)) || (back && same(name, FAILED_LABEL)),
          });
        }
        await postComment(d, job.writeback, stageKey(eventId), stageComment(job, stage, d.label));
        if (stage === "merged" && issue.state === "open") await setState(d, job.writeback, { state: "closed", state_reason: "completed" });
        await d.jobs.recordStage(job.id, stage);
        return true;
      } catch (error) {
        if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) throw new SourceGoneError(error.message);
        throw error;
      }
    },

    async replies(job: Job) {
      const d = await deps();
      const issue = await readIssue(d, job.writeback);
      if (!issue) return { kind: "close", state: "deleted" } satisfies ResumePlan;
      return planGithubResume(job, { state: issue.state, comments: issue.state === "closed" ? [] : await comments(d, job.writeback) });
    },

    async acknowledgeReplies(job: Job, replyIds: readonly string[]) {
      await postComment(await deps(), job.writeback, `resume:${replyIds.join(",")}`, "Answer received, resuming.");
    },

    async stopWanted(open: readonly Job[]) {
      const d = await deps();
      const wanted: { job: Job; reason: string }[] = [];
      for (const job of open) {
        const reason = stopReason(await readIssue(d, job.writeback), d.label, job.stage);
        if (reason) wanted.push({ job, reason });
      }
      return wanted;
    },

    async confirmStop(externalId: string, detail: string) {
      const d = await deps();
      const job = await d.jobs.find({ externalId });
      if (!job || detail === GONE) return { stop: true, reopen: false } as const;
      const issue = await readIssue(d, job.writeback);
      if (!stopReason(issue, d.label, job.stage)) return { stop: false } as const;
      // A closed issue loses its stage label too, so reopening it with the factory label retries it.
      return { stop: true, reopen: issue !== null } as const;
    },

    async note(job: Job, key: string, body: string) {
      await postComment(await deps(), job.writeback, `note:${key}`, body);
    },

    async labels(job: Job) {
      return (await issueOrGone(await deps(), job.writeback)).labels;
    },

    async reopen(job: Job) {
      const d = await deps();
      const issue = await readIssue(d, job.writeback);
      if (issue) await editLabels(d, job.writeback, issue.labels, { add: [], drop: isStageLabel });
    },

    async requeue(job: Job) {
      const d = await deps();
      const issue = await issueOrGone(d, job.writeback);
      await editLabels(d, job.writeback, issue.labels, { add: [d.label], drop: isStageLabel });
      if (issue.state === "closed") await setState(d, job.writeback, { state: "open" });
    },

    describe: (job: Pick<Job, "key">) => `GitHub issue ${job.key}`,

    overrides: githubOverrides,

    closingReference: (job: Job) => (same(job.repo, job.writeback.repo) ? `Closes #${job.writeback.number}` : `Closes ${job.writeback.repo}#${job.writeback.number}`),

    appIntent: githubIssueIntent,

    async localizeImages(job: Pick<Job, "key">, text: string) {
      if (text.search(GITHUB_IMAGE) < 0) return text;
      const d = await deps();
      const found = await d.jobs.find({ key: job.key });
      if (!found) return text;
      const wb = found.writeback;
      const signed = await signedImages(d, wb);
      const timeout = () => AbortSignal.timeout(20_000);
      return localizeImages(text, join(/* turbopackIgnore: true */ d.attachmentsDir, job.key), {
        pattern: GITHUB_IMAGE,
        name: "GitHub",
        fetch: async (url) => {
          const via = signed.get(url);
          const res = via ? await d.fetch(via, { signal: timeout() }) : undefined;
          if (res?.ok) return res;
          return d.fetch(url, { headers: { authorization: `Bearer ${await d.token(at(wb))}` }, signal: timeout() });
        },
      });
    },

    /** Posts the owner's answer from the panel as the App, with an answer marker so the runner reads it as a reply. */
    async reply(job: Job, requestId: string, body: string) {
      await postComment(await deps(), job.writeback, `answer:${requestId}`, body);
    },

    /**
     * Files a job as an open issue with the factory label in the repo the panel picked, else the
     * default. The request id goes in the body, so a double submit or a retry finds the first issue.
     */
    async file(draft: FileDraft) {
      const d = await deps();
      const registry = await d.registry();
      const repo = draft.repo ?? registry.find((r) => r.is_default)?.repo;
      if (!repo) throw new Error("no repository to file the issue in; pick one, or make one the default");
      const prefix = registry.find((r) => r.repo === repo)?.key_prefix;
      const mark = marker(`panel-job:${draft.requestId}`);
      const query = new URLSearchParams({ state: "all", labels: d.label, sort: "created", direction: "desc", per_page: "100" });
      const recent = z.array(issueSchema).parse((await d.request(repo as RepoName, "GET", `/repos/${repo}/issues?${query}`)).json);
      const filed =
        recent.find((issue) => issue.body?.includes(mark)) ??
        (await (async () => {
          const overrides = (draft.labels ?? []).filter((l) => !same(l.group, OVERRIDE_GROUPS.repository)).map((l) => groupLabel(l.group, l.name));
          for (const name of overrides) await createLabel(d, repo, name);
          const body = { title: draft.title, body: `${draft.description}\n\n${mark}`, labels: [d.label, ...(draft.tags ?? []), ...overrides] };
          return issueSchema.parse((await d.request(repo as RepoName, "POST", `/repos/${repo}/issues`, { body })).json);
        })());
      return { key: issueKey(repo, prefix, filed.number), url: filed.html_url };
    },

    /**
     * GitHub has no label groups, so each child becomes a `<Group>: <child>` label, created in every
     * repo the factory takes issues from. It only adds. The Repository group is left out: an
     * issue's repository is the one it is filed in.
     */
    async syncLabelGroups(groups: readonly LabelGroupSpec[]) {
      const d = await deps();
      const names = groups.filter((g) => !same(g.group, OVERRIDE_GROUPS.repository)).flatMap((g) => g.children.map((child) => groupLabel(g.group, child)));
      const created: string[] = [];
      const problems: string[] = [];
      for (const row of (await d.registry()).filter(takesIssues)) {
        try {
          for (const name of names) if (await createLabel(d, row.repo, name)) created.push(`${row.repo}: ${name}`);
        } catch (error) {
          problems.push(`Could not add labels in ${row.repo}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { team: "GitHub", created, problems };
    },
  } satisfies SourceAdapter<"github">;
  return adapter;
}

/** The jobs table as the adapter reads and writes it. */
export function githubJobs(db: NodePgDatabase<typeof schema>): GithubJobs {
  return {
    async find(by) {
      const [row] = await db
        .select({ writeback: jobs.writeback, stage: jobs.stage })
        .from(jobs)
        .where(and(eq(jobs.source, "github"), "key" in by ? eq(jobs.key, by.key) : eq(jobs.external_id, by.externalId)));
      return row && { writeback: SOURCE_SHAPES.github.writeback.parse(row.writeback), stage: row.stage };
    },
    async recordStage(id, stage, at) {
      await db
        .update(jobs)
        .set({ source_state: sql`jsonb_set(${jobs.source_state}, '{stage}', to_jsonb(${stage}::text))`, ...(at && { updated_at: at }) })
        .where(eq(jobs.id, id));
    },
  };
}

const imageFetch = (url: string, init?: RequestInit) => {
  forbidInTest("GitHub's image hosts");
  return fetch(url, init);
};

async function liveDeps(label: string): Promise<GithubDeps> {
  const { db } = await import("../../db/client");
  return {
    request: installationRequest({ api: GITHUB_API, tokens: installationTokens }),
    token: (repo) => installationTokens.get(repo),
    fetch: imageFetch,
    registry: () => db.select().from(repoSettings).orderBy(asc(repoSettings.repo)),
    jobs: githubJobs(db),
    label,
    attachmentsDir: ATTACHMENTS_DIR,
  };
}

const runner = createGithubAdapter(() => liveDeps(loadConfig().factory.label));
// The panel runs on Vercel, with no config file: the App's credentials and the label come from its env.
const panel = createGithubAdapter(() => liveDeps(process.env.FACTORY_LABEL ?? "factory"));

export const github: SourceAdapter<"github"> = {
  ...runner,
  file: panel.file,
  reply: panel.reply,
  panelSyncLabelGroups: panel.syncLabelGroups,
};
