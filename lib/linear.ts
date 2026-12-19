import { createHash } from "node:crypto";
import { z } from "zod";
import { forbidInTest } from "./test-mode";

const ENDPOINT = "https://api.linear.app/graphql";
const TIMEOUT_MS = 15_000;

const userSchema = z.object({ id: z.string(), name: z.string(), email: z.string().nullish() });

const issueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: z.string(),
  description: z.string().nullable(),
  createdAt: z.string(),
  state: z.object({ name: z.string(), type: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string(), parent: z.object({ name: z.string() }).nullish() })) }),
  assignee: userSchema.nullish(),
});
export type LinearIssue = z.infer<typeof issueSchema>;

const backlogIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: z.string(),
  state: z.object({ name: z.string(), type: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string(), parent: z.object({ name: z.string() }).nullish() })) }),
  assignee: userSchema.nullish(),
  /** The relations that name this issue as the related one: in a `blocks` relation, `issue` blocks this one. */
  inverseRelations: z.object({
    nodes: z.array(
      z.object({
        type: z.string(),
        issue: z.object({
          id: z.string(),
          identifier: z.string(),
          title: z.string(),
          url: z.string(),
          state: z.object({ name: z.string(), type: z.string() }),
          assignee: userSchema.nullish(),
          labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
        }),
      }),
    ),
  }),
});
export type LinearBacklogIssue = z.infer<typeof backlogIssueSchema>;

const digestIssueSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  url: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  state: z.object({ name: z.string(), type: z.string() }),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  project: z.object({ name: z.string(), labels: z.object({ nodes: z.array(z.object({ name: z.string(), parent: z.object({ name: z.string() }).nullish() })) }) }).nullish(),
  projectMilestone: z.object({ name: z.string() }).nullish(),
});
export type LinearDigestIssue = z.infer<typeof digestIssueSchema>;

const commentSchema = z.object({ id: z.string(), body: z.string(), createdAt: z.string() });
export type LinearComment = z.infer<typeof commentSchema>;

const stateSchema = z.object({ id: z.string(), name: z.string(), type: z.string() });

// Linear words a deleted entity, or one the key can no longer see, only in the message.
const NOT_FOUND = /^(Could not find referenced|Entity not found)/;

export class LinearError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** Linear stores a create under the id we pass, so a replayed create fails instead of duplicating. */
export function commentId(...parts: string[]) {
  const hex = createHash("sha256").update(`marshal-factory\n${parts.join("\n")}`).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const ATTEMPTS = 3;
const BACKOFF_MS = 250;

const realFetch: typeof fetch = (input, init) => {
  forbidInTest("the Linear API");
  return fetch(input, init);
};

export type LinearOptions = { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> };

// A reset can arrive after Linear applied the write, so every mutation must converge when replayed.
export function linearClient(apiKey: string, { fetch: fetchImpl = realFetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: LinearOptions = {}) {
  async function withRetries(send: () => Promise<Response>) {
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      try {
        res = await send();
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
      }
      if (res && (attempt === ATTEMPTS || (res.status < 500 && res.status !== 429))) return res;
      await sleep(BACKOFF_MS * 2 ** (attempt - 1) * (0.5 + Math.random()));
    }
  }

  async function gql<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>) {
    const body = JSON.stringify({ query, variables });
    const res = await withRetries(() =>
      fetchImpl(ENDPOINT, {
        method: "POST",
        headers: { authorization: apiKey, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    );
    const json = (await res.json().catch(() => {
      throw new LinearError(`Linear answered ${res.status}`, undefined);
    })) as {
      data?: unknown;
      errors?: { message: string; extensions?: { userPresentableMessage?: string; code?: string } }[];
    };
    if (json.errors?.length) {
      const [first] = json.errors;
      throw new LinearError(
        first!.extensions?.userPresentableMessage ?? first!.message,
        first!.message.startsWith("conflict on insert") ? "conflict" : [first!.message, first!.extensions?.userPresentableMessage].some((m) => m && NOT_FOUND.test(m)) ? "not_found" : first!.extensions?.code,
      );
    }
    return schema.parse(json.data);
  }

  return {
    async team(key: string) {
      const data = await gql(
        `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key states { nodes { id name type } } } } }`,
        { key },
        z.object({
          teams: z.object({
            nodes: z.array(
              z.object({ id: z.string(), key: z.string(), states: z.object({ nodes: z.array(stateSchema) }) }),
            ),
          }),
        }),
      );
      const team = data.teams.nodes[0];
      if (!team) throw new LinearError(`No Linear team with key ${key}`, undefined);
      return { id: team.id, states: team.states.nodes };
    },

    async readyIssues(teamKey: string, label: string) {
      const data = await gql(
        `query($team: String!, $label: String!) {
          issues(first: 50, filter: {
            team: { key: { eq: $team } },
            labels: { some: { name: { eqIgnoreCase: $label } } },
            state: { type: { eq: "unstarted" } }
          }) {
            nodes { id identifier title url description createdAt state { name type } labels { nodes { name parent { name } } } assignee { id name email } }
          }
        }`,
        { team: teamKey, label },
        z.object({ issues: z.object({ nodes: z.array(issueSchema) }) }),
      );
      return data.issues.nodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    /** The team's issues that have not started (backlog, triage, unstarted), with their blockers, every page of them. */
    async backlogIssues(teamKey: string) {
      const page = z.object({
        issues: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(backlogIssueSchema) }),
      });
      const issues: LinearBacklogIssue[] = [];
      let after: string | null = null;
      do {
        const data: z.infer<typeof page> = await gql(
          `query($team: String!, $after: String) {
            issues(first: 100, after: $after, filter: {
              team: { key: { eq: $team } },
              state: { type: { in: ["backlog", "unstarted", "triage"] } }
            }) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id identifier title url state { name type } labels { nodes { name parent { name } } } assignee { id name email }
                inverseRelations(first: 50) {
                  nodes { type issue { id identifier title url state { name type } assignee { id name email } labels { nodes { name } } } }
                }
              }
            }
          }`,
          { team: teamKey, after },
          page,
        );
        issues.push(...data.issues.nodes);
        after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
      } while (after);
      return issues;
    },

    /** The team's open issues, plus the ones named in `ids` whatever their state, for the digest; every page, read only. */
    async digestIssues(teamKey: string, ids: readonly string[]) {
      const page = z.object({
        issues: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }), nodes: z.array(digestIssueSchema) }),
      });
      const issues: LinearDigestIssue[] = [];
      let after: string | null = null;
      do {
        // first: 50 and bounded label lists keep each page well under Linear's complexity limit of 10 000.
        const data: z.infer<typeof page> = await gql(
          `query($team: String!, $after: String, $ids: [ID!]) {
            issues(first: 50, after: $after, filter: {
              team: { key: { eq: $team } },
              or: [{ state: { type: { nin: ["completed", "canceled"] } } }, { id: { in: $ids } }]
            }) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id identifier title url createdAt updatedAt state { name type } labels(first: 20) { nodes { name } }
                project { name labels(first: 20) { nodes { name parent { name } } } }
                projectMilestone { name }
              }
            }
          }`,
          { team: teamKey, after, ids },
          page,
        );
        issues.push(...data.issues.nodes);
        after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
      } while (after);
      return issues;
    },

    /** The issue's id, state type and its own team's workflow states, which may not be the factory team's. Takes the id or the key. */
    async issueStates(issueId: string) {
      const data = await gql(
        `query($id: String!) { issue(id: $id) { id state { type } team { states { nodes { id name type position } } } } }`,
        { id: issueId },
        z.object({
          issue: z.object({
            id: z.string(),
            state: z.object({ type: z.string() }),
            team: z.object({ states: z.object({ nodes: z.array(stateSchema.extend({ position: z.number() })) }) }),
          }),
        }),
      );
      return { id: data.issue.id, type: data.issue.state.type, states: data.issue.team.states.nodes };
    },

    /** The user the API key belongs to. */
    async viewer() {
      return (await gql(`query { viewer { id name email } }`, {}, z.object({ viewer: userSchema }))).viewer;
    },

    async issueWithComments(issueId: string) {
      const data = await gql(
        `query($id: String!) {
          issue(id: $id) {
            state { name type }
            comments(first: 100) { nodes { id body createdAt } }
          }
        }`,
        { id: issueId },
        z.object({
          issue: z.object({
            state: z.object({ name: z.string(), type: z.string() }),
            comments: z.object({ nodes: z.array(commentSchema) }),
          }),
        }),
      );
      return { state: data.issue.state, comments: data.issue.comments.nodes };
    },

    /** The issues that still exist, archived and trashed ones included; a deleted id is simply absent. */
    async issuesByIds(ids: string[]) {
      if (ids.length === 0) return [];
      const data = await gql(
        `query($ids: [ID!]) {
          issues(first: 250, filter: { id: { in: $ids } }, includeArchived: true) {
            nodes { id archivedAt trashed state { type name } labels { nodes { name } } }
          }
        }`,
        { ids },
        z.object({
          issues: z.object({
            nodes: z.array(
              z.object({
                id: z.string(),
                archivedAt: z.string().nullable(),
                trashed: z.boolean().nullable(),
                state: z.object({ type: z.string(), name: z.string() }),
                labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
              }),
            ),
          }),
        }),
      );
      return data.issues.nodes;
    },

    async labelsOf(issueId: string) {
      const data = await gql(
        `query($id: String!) { issue(id: $id) { labels { nodes { id name } } } }`,
        { id: issueId },
        z.object({ issue: z.object({ labels: z.object({ nodes: z.array(z.object({ id: z.string(), name: z.string() })) }) }) }),
      );
      return data.issue.labels.nodes;
    },

    async setState(issueId: string, stateId: string) {
      await this.update(issueId, { stateId });
    },

    async update(
      issueId: string,
      input: { stateId?: string; addedLabelIds?: string[]; removedLabelIds?: string[] },
    ) {
      await gql(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
        { id: issueId, input },
        z.object({ issueUpdate: z.object({ success: z.literal(true) }) }),
      );
    },

    /** The team's label of that name, or a workspace label, created on the team if neither exists. */
    async labelId(teamId: string, name: string) {
      const find = async () => {
        const data = await gql(
          `query($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id team { id } } } }`,
          { name },
          z.object({
            issueLabels: z.object({
              nodes: z.array(z.object({ id: z.string(), team: z.object({ id: z.string() }).nullable() })),
            }),
          }),
        );
        return (data.issueLabels.nodes.find((l) => l.team?.id === teamId) ?? data.issueLabels.nodes.find((l) => !l.team))?.id;
      };
      const found = await find();
      if (found) return found;
      const id = commentId("label", teamId, name.toLowerCase());
      try {
        await gql(
          `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }`,
          { input: { id, name, teamId, color: "#eb5757" } },
          z.object({ issueLabelCreate: z.object({ success: z.literal(true) }) }),
        );
        return id;
      } catch (error) {
        if (error instanceof LinearError && error.code === "conflict") {
          const existing = await find();
          if (existing) return existing;
        }
        throw error;
      }
    },

    /** The team's labels and the workspace's, with each one's group. */
    async teamLabels(teamId: string) {
      const data = await gql(
        `query($teamId: ID) {
          issueLabels(first: 250, filter: { or: [{ team: { id: { eq: $teamId } } }, { team: { null: true } }] }) {
            nodes { id name isGroup team { id } parent { id } }
          }
        }`,
        { teamId },
        z.object({
          issueLabels: z.object({
            nodes: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                isGroup: z.boolean(),
                team: z.object({ id: z.string() }).nullable(),
                parent: z.object({ id: z.string() }).nullable(),
              }),
            ),
          }),
        }),
      );
      return data.issueLabels.nodes;
    },

    /** Creates a team label under `id`; false when a label with that id exists already. */
    async createLabel(input: { id: string; teamId: string; name: string; color: string; isGroup?: boolean; parentId?: string }) {
      try {
        await gql(
          `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success } }`,
          { input },
          z.object({ issueLabelCreate: z.object({ success: z.literal(true) }) }),
        );
        return true;
      } catch (error) {
        if (error instanceof LinearError && error.code === "conflict") return false;
        throw error;
      }
    },

    /** Creates the issue under `id`; a replay finds the issue the first create made. */
    async createIssue(input: { id: string; teamId: string; stateId: string; labelIds: string[]; title: string; description: string }) {
      const created = z.object({ identifier: z.string(), url: z.string() });
      try {
        const data = await gql(
          `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier url } } }`,
          { input },
          z.object({ issueCreate: z.object({ issue: created }) }),
        );
        return data.issueCreate.issue;
      } catch (error) {
        if (!(error instanceof LinearError && error.code === "conflict")) throw error;
        const data = await gql(`query($id: String!) { issue(id: $id) { identifier url } }`, { id: input.id }, z.object({ issue: created }));
        return data.issue;
      }
    },

    /** A signed URL to PUT a file to, the headers that PUT needs, and the URL the file then has. */
    async fileUpload(contentType: string, filename: string, size: number) {
      const data = await gql(
        `mutation($contentType: String!, $filename: String!, $size: Int!) {
          fileUpload(contentType: $contentType, filename: $filename, size: $size) {
            uploadFile { uploadUrl assetUrl headers { key value } }
          }
        }`,
        { contentType, filename, size },
        z.object({
          fileUpload: z.object({
            uploadFile: z.object({ uploadUrl: z.string(), assetUrl: z.string(), headers: z.array(z.object({ key: z.string(), value: z.string() })) }),
          }),
        }),
      );
      return data.fileUpload.uploadFile;
    },

    /** Returns false when a comment with this id already exists. */
    async comment(issueId: string, id: string, body: string) {
      try {
        await gql(
          `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
          { input: { id, issueId, body } },
          z.object({ commentCreate: z.object({ success: z.literal(true) }) }),
        );
        return true;
      } catch (error) {
        if (error instanceof LinearError && error.code === "conflict") return false;
        throw error;
      }
    },
  };
}
export type LinearClient = ReturnType<typeof linearClient>;
