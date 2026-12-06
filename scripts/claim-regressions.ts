import "./test-guard";
import assert from "node:assert/strict";
import { eq, like, sql } from "drizzle-orm";
import type { JobRow, RepoSettingsRow } from "../db/schema";

const { db } = await import("../db/client");
const { intentReceipts, intents, jobs, machines, people } = await import("../db/schema");
const { announceClaims, checkPullRequests, claim, claimLaunch, deliverStops, threads, toLaunch, writeBack } = await import("../runner/ops");
const { inboxKind, inboxReason } = await import("../lib/inbox");
const { registerPerson, thisPerson } = await import("../runner/person");
const { matchPerson } = await import("../lib/people");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { config } = await import("../runner/config");
const { sourceFor } = await import("../lib/sources");
const { SourceGoneError } = await import("../lib/sources/types");
const { github } = await import("../lib/github/pulls");
const { closeBroadcast, deliveryFor, leaseIntent, receiptIntent } = await import("../runner/intents");
const { linearJob } = await import("./fixtures");
const { NO_OVERRIDES } = await import("../lib/ticket-overrides");
const { DEFAULT_ROUTING } = await import("../lib/routing");
type Adapter = NonNullable<NonNullable<Parameters<typeof claim>[0]>["sources"]>[number];

const prefix = `claim-regress-${Date.now()}`;
// Only this script's jobs: the test branch copies a real database.
const ours = async () => (await db.select({ key: jobs.key }).from(jobs).where(like(jobs.key, `${prefix}-%`))).map((j) => j.key);
const REPO = "ski043/factory-demo";
const slot = (id: string, over: Partial<{ repos: string[]; maxInFlight: number }> = {}) => ({ id, repos: [REPO], maxInFlight: 1, ...over });
const ownerOf = async (key: string) => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]!.machine_id;

const sent: string[] = [];
threads.state = async () => "running";
threads.send = async (threadId) => void sent.push(threadId);

try {
  const rounds = 50;
  const claimMs: number[] = [];
  // A runner's pool is warm; opening a second TLS connection to Neon costs most of a second once.
  const coldStart = performance.now();
  await Promise.all([db.execute(sql`select pg_sleep(0.05)`), db.execute(sql`select pg_sleep(0.05)`)]);
  console.log(`opening two pool connections: ${Math.round(performance.now() - coldStart)} ms`);
  for (let round = 0; round < rounds; round++) {
    const key = `${prefix}-race-${round}`;
    await db.insert(jobs).values(linearJob(key, key));
    const timed = async (machine: string) => {
      const started = performance.now();
      const won = await claimLaunch(key, `pending:${machine}`, slot(`${prefix}-${machine}-${round}`));
      claimMs.push(performance.now() - started);
      return won;
    };
    const wins = (await Promise.all([timed("a"), timed("b")])).filter(Boolean).length;
    assert.equal(wins, 1, `round ${round}: exactly one machine wins the launch claim`);
    assert.match((await ownerOf(key)) ?? "", new RegExp(`^${prefix}-[ab]-${round}$`), `round ${round}: the winner owns the job`);
  }
  const pingMs: number[] = [];
  for (let round = 0; round < rounds; round++) {
    const ping = async () => {
      const started = performance.now();
      await db.execute(sql`select 1`);
      pingMs.push(performance.now() - started);
    };
    await Promise.all([ping(), ping()]);
  }
  const quantiles = (ms: number[]) => {
    const sorted = [...ms].sort((x, y) => x - y);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
    return { median: at(0.5), p75: at(0.75), p95: at(0.95), max: at(1) };
  };
  const show = ({ median, p95, max }: ReturnType<typeof quantiles>) => `median ${median.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${max.toFixed(1)} ms`;
  const claims = quantiles(claimMs);
  const floor = quantiles(pingMs);
  console.log(`racing claims: ${claimMs.length} calls, ${show(claims)}`);
  console.log(`racing select 1, the network floor: ${pingMs.length} calls, ${show(floor)}`);
  // Against the floor, not a fixed budget: far from the database, a lost packet adds a ~200 ms TCP
  // retransmit to a tenth of the calls. A claim that waits on the other's lock slows half of them.
  assert.ok(claims.p75 <= floor.p75 + 25, "three in four racing claims cost one round trip, as select 1 does; the numbers are printed above");

  const full = `${prefix}-full`;
  await db.insert(jobs).values([
    linearJob(`${full}-busy`, `${full}-busy`, { stage: "implementing", machine_id: full, t3_thread_id: "thread-busy" }),
    linearJob(`${full}-next`, `${full}-next`),
  ]);
  assert.equal(await claimLaunch(`${full}-next`, "pending:1", slot(full)), false, "a machine at maxInFlight claims nothing");
  assert.equal(await ownerOf(`${full}-next`), null, "and the job stays free");
  assert.equal(await claimLaunch(`${full}-next`, "pending:1", slot(full, { maxInFlight: 2 })), true, "the same machine with room claims it");
  await db.update(jobs).set({ stage: "pr" }).where(eq(jobs.key, `${full}-busy`));
  await db.insert(jobs).values(linearJob(`${full}-after`, `${full}-after`));
  assert.equal(await claimLaunch(`${full}-after`, "pending:2", slot(full, { maxInFlight: 2 })), true, "a job in pr frees its slot");

  const elsewhere = `${prefix}-elsewhere`;
  await db.insert(jobs).values(linearJob(elsewhere, elsewhere, { repo: "ski043/other-repo" }));
  assert.equal(await claimLaunch(elsewhere, "pending:1", slot(`${prefix}-a`)), false, "a machine without the job's repo skips it");
  assert.equal(await claimLaunch(elsewhere, "pending:1", slot(`${prefix}-b`, { repos: [REPO, "ski043/other-repo"] })), true, "a machine with the repo claims it");
  assert.equal(await claimLaunch(elsewhere, "pending:2", slot(`${prefix}-c`, { repos: [] })), false, "a machine with no repos claims nothing");

  const theirs = `${prefix}-theirs`;
  await db.insert(jobs).values(
    linearJob(theirs, theirs, { stage: "failed", stage_event_id: `stop:${theirs}:1:x`, stage_summary: "Stopped.", t3_thread_id: "their-thread", machine_id: `${prefix}-other` }),
  );
  assert.deepEqual(await deliverStops(), [], "a stop owed to another machine's thread is left to that machine");
  assert.deepEqual(sent, [], "and nothing is sent from here");

  const pr = (n: number) => `https://github.com/ski043/factory-demo/pull/${900_000 + n}`;
  await db.insert(jobs).values([
    linearJob(`${prefix}-resume`, `${prefix}-resume`, { stage: "queued", pr_url: pr(1) }),
    linearJob(`${prefix}-their-pr`, `${prefix}-their-pr`, { stage: "pr", pr_url: pr(2), machine_id: `${prefix}-other`, t3_thread_id: "their-pr-thread" }),
    linearJob(`${prefix}-free-pr`, `${prefix}-free-pr`, { stage: "pr", pr_url: pr(3) }),
  ]);
  github.pullRequest = async (url) =>
    url === pr(3) ? { state: "open", mergeable: "conflicting", headSha: "h", title: "t" } : { state: "merged", mergeable: "unknown", headSha: "h", title: "t" };
  const checked = await checkPullRequests({ only: await ours() });
  const erroredKeys = checked.errors.map((e) => e.key);
  assert.ok(erroredKeys.includes(`${prefix}-resume`), "a merged PR of a job no machine holds is posted as merged (refused in test mode)");
  assert.ok(!erroredKeys.includes(`${prefix}-their-pr`), "another machine's PR is left to that machine");
  assert.deepEqual(checked.conflicts, [], "a conflicting PR of a job no machine holds is not sent back");
  assert.deepEqual(sent, [], "so no thread is messaged");

  const written: string[] = [];
  const linear = sourceFor("linear");
  linear.writeBack = async (job, transition) => (written.push(`${job.key}:${transition.stage}`), true);
  await db.update(jobs).set({ stage: "merged", stage_event_id: "e-merged" }).where(eq(jobs.key, `${prefix}-resume`));
  await db.update(jobs).set({ stage_event_id: "e-theirs" }).where(eq(jobs.key, `${prefix}-their-pr`));
  await writeBack({ only: await ours() });
  assert.ok(written.includes(`${prefix}-resume:merged`), "the merge of a job no machine holds reaches its source");
  assert.ok(!written.some((w) => w.startsWith(`${prefix}-their-pr:`)), "another machine's job is written back by that machine");

  await db.insert(jobs).values([
    linearJob(`${prefix}-wb-bad`, `${prefix}-wb-bad`, { stage: "failed", stage_event_id: "e-bad", machine_id: TEST_MACHINE_ID }),
    linearJob(`${prefix}-wb-good`, `${prefix}-wb-good`, { stage: "failed", stage_event_id: "e-good", machine_id: TEST_MACHINE_ID }),
  ]);
  linear.writeBack = async (job) => {
    if (job.key === `${prefix}-wb-bad`) throw new Error("Linear says the issue is gone");
    return true;
  };
  const failedPass = await writeBack({ only: await ours() });
  assert.deepEqual(failedPass.errors, [`${prefix}-wb-bad: Linear says the issue is gone`], "a failing write-back is reported, not thrown");
  const synced = async (key: string) => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]!.synced_event_id;
  assert.equal(await synced(`${prefix}-wb-good`), "e-good", "and the job after it is still written back");
  assert.equal(await synced(`${prefix}-wb-bad`), null, "while the failed one stays unsynced for the next pass");
  const attempts: string[] = [];
  linear.writeBack = async (job) => {
    attempts.push(job.key);
    if (job.key === `${prefix}-wb-bad`) throw new SourceGoneError("Could not find referenced Issue.");
    return true;
  };
  const gonePass = await writeBack({ only: await ours() });
  assert.deepEqual(gonePass.gaveUp, [{ key: `${prefix}-wb-bad`, reason: "Could not find referenced Issue." }], "a transient error retried next pass, and a gone issue is given up on");
  assert.deepEqual(gonePass.errors, []);
  attempts.length = 0;
  const afterPass = await writeBack({ only: await ours() });
  assert.deepEqual([attempts, afterPass.gaveUp, afterPass.errors], [[], [], []], "a given-up job is not attempted again");
  assert.equal(await synced(`${prefix}-wb-bad`), "e-bad", "its event is recorded as synced");

  await db.insert(jobs).values([
    linearJob(`${prefix}-an-bad`, `${prefix}-an-bad`, { stage: "queued", machine_id: TEST_MACHINE_ID }),
    linearJob(`${prefix}-an-good`, `${prefix}-an-good`, { stage: "queued", machine_id: TEST_MACHINE_ID }),
  ]);
  const announced: string[] = [];
  linear.announceClaim = async (job) => {
    if (job.key === `${prefix}-an-bad`) throw new Error("no access");
    announced.push(job.key);
  };
  await assert.rejects(announceClaims(), /could not announce .*an-bad: no access/, "a failing announcement is reported");
  assert.ok(announced.includes(`${prefix}-an-good`), "and the job after it is still announced");

  await db.delete(jobs).where(eq(jobs.repo, REPO));
  await db.insert(jobs).values([
    linearJob(`${prefix}-queued`, `${prefix}-queued`),
    linearJob(`${prefix}-other-busy`, `${prefix}-other-busy`, { stage: "implementing", machine_id: `${prefix}-other` }),
  ]);
  const drafts = ["1", "2", "3"].map((d) => ({
    externalId: `${prefix}-${d}`,
    key: `${prefix}-${d}`,
    title: d,
    url: "u",
    description: null,
    writeback: { kind: "linear" as const, issueId: `${prefix}-${d}` },
    sourceState: { state: "Todo", labels: [] },
  }));
  const source = { source: "linear", ready: async () => drafts, overrides: () => NO_OVERRIDES } as unknown as Adapter;
  const maxInFlight = config.factory.maxInFlight;
  config.factory.maxInFlight = 2;
  const claimed = await claim({ sources: [source], repos: async () => [REPO], registry: async () => [] }).finally(() => (config.factory.maxInFlight = maxInFlight));
  assert.deepEqual(
    claimed.claimed,
    [`${prefix}-1`],
    "with maxInFlight 2 and one free queued job in its repo, a machine claims one more; another machine's work does not count",
  );

  // --- people: a ticket's assignee decides whose runner works it
  const alice = `${prefix}-alice`;
  const bob = `${prefix}-bob`;
  const personRow = (id: string) => ({ id, email: `${id}@example.com`, display_name: id, linear_user_id: `lin-${id}`, created_at: new Date(), updated_at: new Date() });
  await db.insert(people).values([personRow(alice), personRow(bob)]);
  const everyone = await db.select().from(people).where(like(people.id, `${prefix}-%`));
  assert.equal(matchPerson(everyone, { linearUserId: `lin-${bob}` }), bob, "an assignee matches by source id");
  assert.equal(matchPerson(everyone, { linearUserId: "lin-unknown", email: ` ${alice.toUpperCase()}@Example.com` }), alice, "else by email, in any case");
  assert.equal(matchPerson(everyone, { linearUserId: "lin-unknown", email: "stranger@example.com" }), null, "someone who runs no runner is nobody's");
  assert.equal(matchPerson(everyone, null), null, "an unassigned ticket is nobody's");

  await db.delete(jobs).where(eq(jobs.repo, REPO));
  // Bob's backlog: queued, launched by no machine yet, all his.
  await db.insert(jobs).values([1, 2, 3].map((n) => linearJob(`${prefix}-bob-${n}`, `${prefix}-bob-${n}`, { responsible_id: bob })));
  const assigned = (d: string, assignee: { linearUserId?: string; email?: string } | null) => ({
    externalId: `${prefix}-10${d}`,
    key: `${prefix}-10${d}`,
    title: d,
    url: "u",
    description: null,
    writeback: { kind: "linear" as const, issueId: `${prefix}-10${d}` },
    sourceState: { state: "Todo", labels: [] },
    assignee,
  });
  let peopleDrafts = [
    assigned("1", { linearUserId: `lin-${alice}` }),
    assigned("2", null),
    assigned("3", { linearUserId: `lin-${bob}` }),
    assigned("4", { email: `${alice}@example.com` }),
  ];
  const peopleSource = { source: "linear", ready: async () => peopleDrafts, overrides: () => NO_OVERRIDES } as unknown as Adapter;
  const claimAs = async (person: string | null) => {
    config.factory.maxInFlight = 2;
    return claim({ sources: [peopleSource], repos: async () => [REPO], registry: async () => [], person: async () => person }).finally(() => (config.factory.maxInFlight = maxInFlight));
  };
  const responsibleOf = async (key: string) => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]?.responsible_id;
  const first = await claimAs(alice);
  assert.deepEqual(
    [first.claimed, first.elsewhere],
    [[`${prefix}-101`, `${prefix}-102`], [`${prefix}-103`]],
    "bob's queued backlog does not count against alice's machine: it claims her ticket and an unassigned one, and leaves bob's for his runner",
  );
  assert.deepEqual([await responsibleOf(`${prefix}-101`), await responsibleOf(`${prefix}-102`)], [alice, null], "the claim records whose ticket it is");
  assert.equal(await responsibleOf(`${prefix}-103`), undefined, "and claims nothing of bob's");

  peopleDrafts = peopleDrafts.map((d) => (d.key === `${prefix}-102` ? { ...d, assignee: { linearUserId: `lin-${bob}` } } : d));
  const second = await claimAs(alice);
  assert.deepEqual(second.reassigned, [`${prefix}-102`], "a queued ticket assigned to bob before any launch moves to him on the next pass");
  assert.equal(await responsibleOf(`${prefix}-102`), bob);
  assert.deepEqual(second.claimed, [`${prefix}-104`], "so it frees alice's slot, and her ticket matched by email takes it");
  assert.equal(await responsibleOf(`${prefix}-104`), alice);

  const nobody = await claimAs(null);
  assert.deepEqual([nobody.claimed, nobody.elsewhere], [[], [`${prefix}-101`, `${prefix}-102`, `${prefix}-103`, `${prefix}-104`]], "a runner that names nobody leaves every assigned ticket");

  const route = (machine: string, person?: string | null) => ({ ...slot(`${prefix}-${machine}`, { maxInFlight: 10 }), person });
  assert.equal(await claimLaunch(`${prefix}-bob-1`, "pending:a", route("alice-mac", alice)), false, "alice's machine does not launch bob's job");
  assert.equal(await claimLaunch(`${prefix}-bob-1`, "pending:n", route("nobody-mac")), false, "nor does a machine that names nobody");
  assert.equal(await ownerOf(`${prefix}-bob-1`), null, "so it waits for bob");
  assert.equal(await claimLaunch(`${prefix}-bob-1`, "pending:b", route("bob-mac", bob)), true, "bob's machine launches it");
  await db.insert(jobs).values(linearJob(`${prefix}-free`, `${prefix}-free`));
  assert.equal(await claimLaunch(`${prefix}-free`, "pending:n", route("nobody-mac", null)), true, "any machine launches an unassigned job");

  // --- the brief gate: a repo that requires a context pack holds an issue without one (lib/context-pack.ts)
  await db.delete(jobs).where(eq(jobs.repo, REPO));
  const PACK = "## Goal\nG\n## Acceptance\nA\n## Files\n- a.ts:1 — x\n## Verify\n`bun test`";
  const briefDraft = (d: string, description: string | null) => ({
    externalId: `${prefix}-brief-${d}`,
    key: `${prefix}-brief-${d}`,
    title: `brief ${d}`,
    url: "u",
    description,
    writeback: { kind: "linear" as const, issueId: `${prefix}-brief-${d}` },
    sourceState: { state: "Todo", labels: [] },
  });
  let briefDrafts = [briefDraft("1", "Fix the login page.")];
  const briefSource = { source: "linear", ready: async () => briefDrafts, overrides: () => NO_OVERRIDES } as unknown as Adapter;
  const repoRow = (require_brief: boolean): RepoSettingsRow => ({
    repo: REPO,
    display_name: null,
    is_default: true,
    enabled: true,
    provider: null,
    effort: null,
    execution: null,
    autonomy: "off",
    protected_paths: null,
    max_changed_lines: null,
    require_bugbot: false,
    key_prefix: null,
    queue_when_unblocked: false,
    require_brief,
    onboarding_state: null,
    onboarding_detail: null,
    onboarding_started_at: null,
    onboarding_at: null,
    updated_at: new Date(),
    updated_by: "test",
  });
  const claimBriefs = async (requireBrief: boolean, room = 1) => {
    config.factory.maxInFlight = room;
    return claim({ sources: [briefSource], repos: async () => [REPO], registry: async () => [repoRow(requireBrief)], person: async () => null }).finally(
      () => (config.factory.maxInFlight = maxInFlight),
    );
  };
  const jobOf = async (key: string) => (await db.select().from(jobs).where(eq(jobs.key, key)))[0]!;
  const briefItem = (job: JobRow) => ({ kind: inboxKind(job)!, job, decision: null, at: job.updated_at });
  const launchable = async () => (await toLaunch(DEFAULT_ROUTING)).map((l) => l.key).filter((key) => key.startsWith(`${prefix}-brief-`));
  const legacyKey = `${prefix}-brief-1`;

  const here = { id: TEST_MACHINE_ID, repos: [REPO], maxInFlight: 10, person: null };
  const off = await claimBriefs(false);
  assert.deepEqual([off.claimed, off.held], [[legacyKey], undefined], "off: a legacy issue is claimed as before");
  assert.equal((await jobOf(legacyKey)).brief_missing, null);
  assert.equal(inboxKind(await jobOf(legacyKey)), null, "and is not in Needs you");
  assert.deepEqual(await launchable(), [legacyKey], "and launches");
  assert.equal(await claimLaunch(legacyKey, "pending:legacy", here), true);

  const heldKey = `${prefix}-brief-2`;
  const readyKey = `${prefix}-brief-3`;
  briefDrafts = [briefDraft("2", "Fix the login page.\n\n## Goal\nG"), briefDraft("3", PACK)];
  const on = await claimBriefs(true, 2);
  assert.deepEqual([on.held, on.claimed], [[heldKey], [readyKey]], "on: the issue lacking a brief is held, and the complete one is claimed");
  assert.equal(on.inFlight, 2, "the held job takes no slot: the launching legacy job and the complete one fill the two");
  const held = await jobOf(heldKey);
  assert.deepEqual([held.stage, held.brief_missing, held.machine_id], ["queued", ["Acceptance", "Files", "Verify"], null]);
  assert.equal(inboxKind(held), "brief", "Needs you shows it");
  assert.equal(
    inboxReason(briefItem(held)),
    "The issue's context pack is missing Acceptance, Files and Verify. Add them to the issue (see docs/context-pack.md) and it launches on the next pass.",
  );
  assert.deepEqual(await launchable(), [readyKey], "only the complete one is offered to launch");
  assert.equal(await claimLaunch(heldKey, "pending:held", here), false, "and a held job cannot be claimed for a launch");
  const announcedBriefs: string[] = [];
  linear.announceClaim = async (job) => void announcedBriefs.push(job.key);
  await db.update(jobs).set({ machine_id: TEST_MACHINE_ID }).where(eq(jobs.key, heldKey));
  await announceClaims();
  await db.update(jobs).set({ machine_id: null }).where(eq(jobs.key, heldKey));
  assert.deepEqual([announcedBriefs.includes(legacyKey), announcedBriefs.includes(heldKey)], [true, false], "a held job is never announced");

  const atCapacity = await claimBriefs(true, 2);
  assert.deepEqual([atCapacity.claimed, atCapacity.held, atCapacity.refreshed], [[], undefined, undefined], "a full machine still sees nothing new, and an unchanged issue rewrites nothing");

  briefDrafts = [briefDraft("2", `Fix the login page.\n\n${PACK}`), briefDraft("3", PACK)];
  const edited = await claimBriefs(true, 3);
  assert.deepEqual(edited.refreshed, [heldKey], "editing the issue refreshes the queued job");
  const released = await jobOf(heldKey);
  assert.deepEqual([released.brief_missing, released.description, inboxKind(released)], [null, `Fix the login page.\n\n${PACK}`, null], "and releases it");
  assert.equal(edited.inFlight, 3, "a released job holds its slot");
  assert.deepEqual((await launchable()).sort(), [heldKey, readyKey].sort(), "it launches on this pass");

  briefDrafts = [briefDraft("2", "Fix the login page.")];
  assert.deepEqual((await claimBriefs(true, 3)).refreshed, [heldKey], "an issue that loses its pack before launch is held again");
  assert.deepEqual((await jobOf(heldKey)).brief_missing, ["Goal", "Acceptance", "Files", "Verify"]);
  const relaxed = await claimBriefs(false, 3);
  assert.deepEqual(relaxed.refreshed, [heldKey], "turning the setting off releases it");
  assert.equal((await jobOf(heldKey)).brief_missing, null);

  // --- the runner's person: recorded at startup, with the source id only when the key is theirs
  const carolMachine = `${prefix}-carol-mac`;
  await db.insert(machines).values({ id: carolMachine, name: carolMachine, last_seen_at: new Date(), heartbeat: {} });
  const carol = `${prefix}-carol@example.com`;
  const logged: string[] = [];
  const log = (event: string) => void logged.push(event);
  config.factory.person = carol.toUpperCase();
  try {
    const foreign = await registerPerson(carolMachine, log, async () => ({ linearUserId: "lin-someone-else", email: "someone@example.com", name: "Someone" }));
    const [carolRow] = await db.select().from(people).where(eq(people.email, carol));
    assert.deepEqual([carolRow?.id, carolRow?.linear_user_id, carolRow?.display_name], [foreign.id, null, `${prefix}-carol`], "a key that is someone else's records no source id for this person");
    assert.deepEqual(logged, ["person:other-viewer"]);
    const own = await registerPerson(carolMachine, log, async () => ({ linearUserId: `lin-${prefix}-carol`, email: carol.toUpperCase(), name: "Carol" }));
    const [again] = await db.select().from(people).where(eq(people.email, carol));
    assert.deepEqual([own.id, again?.linear_user_id, again?.display_name], [foreign.id, `lin-${prefix}-carol`, `${prefix}-carol`], "the same row gets her own source id; the name stays as first set");
    assert.equal((await db.select().from(machines).where(eq(machines.id, carolMachine)))[0]!.person_id, own.id, "and the machine is marked hers");
    assert.equal(await thisPerson(), own.id, "the runner routes as her");
    config.factory.person = undefined;
    assert.deepEqual(await registerPerson(carolMachine, log), { person: null, id: null, machine: "marked" }, "a runner that names nobody");
    assert.equal((await db.select().from(machines).where(eq(machines.id, carolMachine)))[0]!.person_id, null, "marks its machine as no one's");
  } finally {
    config.factory.person = undefined;
  }

  const lease = `${prefix}-lease`;
  await db.insert(intents).values({ id: lease, kind: "stop", created_at: new Date() });
  const leases = await Promise.all([leaseIntent(lease, `${prefix}-a`), leaseIntent(lease, `${prefix}-b`)]);
  assert.equal(leases.filter(Boolean).length, 1, "two machines leasing at once: one gets it");
  const holder = leases[0] ? `${prefix}-a` : `${prefix}-b`;
  const other = leases[0] ? `${prefix}-b` : `${prefix}-a`;
  assert.equal(await leaseIntent(lease, other), false, "a live lease is not taken by another machine");
  assert.equal(await leaseIntent(lease, holder), false, "nor by its holder, whose earlier step may still be running");
  await db.update(intents).set({ lease_until: sql`now() - interval '1 second'` }).where(eq(intents.id, lease));
  assert.equal(await leaseIntent(lease, other), true, "an expired lease is retaken");
  assert.equal((await db.select().from(intents).where(eq(intents.id, lease)))[0]!.leased_by, other);
  await db.update(intents).set({ handled_at: new Date(), lease_until: null }).where(eq(intents.id, lease));
  assert.equal(await leaseIntent(lease, holder), false, "a handled intent is never leased");

  assert.equal(deliveryFor("claim", null, "a"), "lease");
  assert.equal(deliveryFor("claim", "b", "a"), "lease", "a claim goes to any machine");
  for (const kind of ["stop", "answer", "merged"] as const) {
    assert.equal(deliveryFor(kind, "a", "a"), "lease", `${kind} goes to the job's machine`);
    assert.equal(deliveryFor(kind, "b", "a"), "skip", `${kind} skips every other machine`);
    assert.equal(deliveryFor(kind, null, "a"), "lease", `${kind} for a job no machine holds goes to any machine`);
  }
  assert.equal(deliveryFor("recheck_conflicts", "b", "a"), "receipt", "a recheck is a broadcast");

  await db.delete(machines);
  const now = new Date();
  const machineRow = (id: string, lastSeen: Date) => ({ id, name: id, last_seen_at: lastSeen, heartbeat: {} });
  await db.insert(machines).values([machineRow(`${prefix}-a`, now), machineRow(`${prefix}-b`, now), machineRow(`${prefix}-gone`, new Date(Date.now() - 3_600_000))]);
  const broadcast = `${prefix}-broadcast`;
  await db.insert(intents).values({ id: broadcast, kind: "recheck_conflicts", created_at: now });
  const isOpen = async () => (await db.select().from(intents).where(eq(intents.id, broadcast)))[0]!.handled_at === null;
  assert.equal(await receiptIntent(broadcast, `${prefix}-a`), true, "machine a takes the broadcast");
  assert.equal(await receiptIntent(broadcast, `${prefix}-a`), false, "and a replay on machine a does not");
  await closeBroadcast(broadcast);
  assert.equal(await isOpen(), true, "the broadcast stays open while an online machine has no receipt");
  assert.equal(await receiptIntent(broadcast, `${prefix}-b`), true, "machine b takes it too");
  await closeBroadcast(broadcast);
  assert.equal(await isOpen(), false, "it closes once every online machine has a receipt; an offline one is not waited for");
  assert.deepEqual(
    (await db.select().from(intentReceipts).where(eq(intentReceipts.intent_id, broadcast))).map((r) => r.machine_id).sort(),
    [`${prefix}-a`, `${prefix}-b`],
    "one receipt per machine",
  );
  const handover = `${prefix}-handover`;
  await db.insert(intents).values({ id: handover, kind: "recheck_conflicts", created_at: new Date() });
  assert.equal(await receiptIntent(handover, `${prefix}-gone`), true, "a machine that is offline now took the broadcast earlier");
  assert.equal(await receiptIntent(handover, `${prefix}-a`), true);
  await closeBroadcast(handover);
  assert.equal(
    (await db.select().from(intents).where(eq(intents.id, handover)))[0]!.handled_at,
    null,
    "two receipts for two online machines, but one is the offline machine's: b has none, so it stays open",
  );
  await receiptIntent(handover, `${prefix}-b`);
  await closeBroadcast(handover);
  assert.notEqual((await db.select().from(intents).where(eq(intents.id, handover)))[0]!.handled_at, null, "it closes once every online machine has a receipt");

  const stale = `${prefix}-stale`;
  await db.insert(intents).values({ id: stale, kind: "recheck_conflicts", created_at: new Date(Date.now() - 11 * 60_000) });
  await closeBroadcast(stale);
  assert.notEqual((await db.select().from(intents).where(eq(intents.id, stale)))[0]!.handled_at, null, "an old broadcast expires without receipts");

  console.log("claim regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(intents).where(like(intents.id, `${prefix}%`));
  await db.delete(jobs).where(like(jobs.key, `${prefix}%`));
  await db.delete(machines).where(like(machines.id, `${prefix}%`));
  await db.delete(people).where(like(people.email, `${prefix}%`));
  process.exit(process.exitCode ?? 0);
}
