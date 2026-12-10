# The factory's core

The factory is five contracts and one agent interface. Everything else (the panel, notifications, Modal, demos, backlog, spend) serves them. This page names each contract and the line that defines it, and lists every channel between the factory and an agent thread. It describes contracts, not steps: what a thread does, and in what order, is in [playbooks/factory.md](../playbooks/factory.md). The sizes and history are in [the v0.1.0 baseline](archive/v0.1.0-baseline.md#2-the-22-the-factory-in-one-picture), and the plan that moves the interface to files and executables is [v0.2.0](plans/v0.2.0.md).

```
issue ──claim──▶ job ──launch──▶ one thread on factory/<KEY>
                  ▲                      │
                  ├──── report_stage ────┤   stage protocol
                  └──── evidence@sha ────┘   factory-verify
                  │
        merge decision = f(assessment, evidence at head, PR facts)
                  │
        merge │ handover to the owner │ wait for an answer
```

Every `path:line` on this page is checked by `scripts/playbook-regressions.ts`: the file must exist, the line must be inside it, and a name in parentheses right after an anchor must appear on that line.

## The five contracts

1. **Job state machine.** One job per issue, one attempt per branch, and stages that move only along a table. The stages are `lib/events.ts:36` (`STAGES`), and the moves each cause allows are `lib/stages.ts:25` (`STAGE_TRANSITIONS`). Ingest applies a stage event only when `lib/stages.ts:60` (`decideStage`) says so: a duplicate, an older event or an earlier attempt's branch is skipped, and a move the table lacks is refused and stored with the reason. The job key is the branch: `lib/factory.ts:32` (`attemptBranch`) makes `factory/<KEY>` for attempt 1 and `factory/<KEY>-a<n>` after it. The row is `db/schema.ts:165` (`jobs`).

2. **Stage protocol.** A thread says where it is with one call that carries a stage, a summary, and for `pr` the PR URL and the merge assessment, or for `waiting` the question. The shape is `lib/events.ts:70` (`stageReportSchema`), and the assessment is `lib/assessment.ts:44` (`assessmentInputSchema`). The tool validates in `mcp/factory-report.ts:50` (`registerTool`). Under Claude Code the `PostToolUse` hook turns the accepted call into the stage event, in `hooks/report.ts:184` (`PostToolUse`); under any other harness the server posts it itself through the outbox. Either way the event reaches the same `decideStage`.

3. **Evidence at head.** A merge needs checks that ran at exactly the PR's head on a clean tree. `factory-verify`, in `hooks/verify.ts:83` (`main`), runs the checks of the recipe named in `lib/recipe.ts:8` (`RECIPE_PATH`), else the `package.json` scripts, and reports one evidence event for the SHA it ran at; uncommitted changes, or a HEAD that moved while it ran, mark the evidence dirty. `lib/evidence.ts:206` (`headEvidence`) reads the evidence against the head: missing, stale, dirty, incomplete, untrusted (another command than the recipe's), failed or verified.

4. **Merge decision.** A pure function of the facts: `lib/merge-decision.ts:249` (`decideMerge`) returns `merge`, `handover` or `pending` with its reasons. The agent's assessment is one input; it can turn a merge into a handover but never lifts a hard limit, `lib/merge-decision.ts:172` (`hardLimits`), or the evidence limit, `lib/merge-decision.ts:201` (`evidenceReasons`). The runner gathers the facts and stores each decision in `runner/merge-decision.ts:155` (`decideMerges`), and only it merges, in `runner/merge-service.ts:154` (`mergeNow`).

5. **Context pack.** An issue arrives as named sections: `lib/context-pack.ts:4` (`PACK_SECTIONS`), parsed by `lib/context-pack.ts:37` (`parseContextPack`). A repo that requires a brief holds an issue that lacks a required section; the test is `lib/context-pack.ts:72` (`briefMissing`). The launch message hands each section over unchanged as its own block, in `runner/jobs/messages.ts:13` (`issueSection`). The template is [docs/context-pack.md](context-pack.md).

## Agent interface

Everything a thread reads, runs or emits. "In" is factory to thread; "out" is thread to factory. The v0.2.0 targets follow the plan's spine: what an agent reads is a file in the job directory (`$FACTORY_JOB_DIR`), and what it does is an executable.

| Channel | Dir | Today's carrier | v0.2.0 target carrier |
| --- | --- | --- | --- |
| Launch: title, URL and the unattended rules (report every stage, never ask, never merge, verify before `pr`) | in | First T3 message, `runner/jobs/messages.ts:29` (`launchMessage`), lines `runner/jobs/messages.ts:34` to `runner/jobs/messages.ts:37` | File `issue.md` |
| Launch: closing reference for the PR body | in | Same message, `runner/jobs/messages.ts:32` (`closingReference`) | File `issue.md` |
| Launch: issue text or context pack | in | Same message, `runner/jobs/messages.ts:40` (`issueSection`) | Files `issue.md` and `pack/<section>` |
| Launch: previous failure, owner note, resume answer | in | Same message, `runner/jobs/messages.ts:41` to `runner/jobs/messages.ts:55` | File `attempt.md` |
| Launch: model routing | in | Same message, `lib/routing.ts:42` (`routingSection`) | File `routing.json` |
| Issue images | in | Saved on the thread's machine and listed in the message, `runner/jobs/messages.ts:65` (`withLocalImages`) | Files `images/` |
| Playbook path, and how a repo copy ranks | in | Last section of the message, `lib/playbook.ts:41` (`playbookSection`); the file is `playbooks/factory.md` | File `playbook.md` |
| `worker.md` | in | PStack's `poteto-mode` skill folder, named by the playbook in each subagent brief | File `worker.md` |
| Implementer subagents | in | `agents/factory-implementer.md`, installed under `.claude/agents` by `lib/target-wiring.ts:72` (`IMPLEMENTER_AGENT`) | Unchanged: harness configuration, not job data |
| Follow-ups: merge conflict, requested changes, answer to a question, idle nudge, usage-limit reset, stop | in | Later T3 messages: `lib/conflicts.ts:38`, `lib/inbox.ts:238`, `lib/resume.ts:13`, `lib/watchdog.ts:64`, `runner/jobs/usage-limit.ts:13`, `runner/jobs/stop-requests.ts:126` | A file in `messages/`; the T3 message only wakes the thread and names it |
| `report_stage` | out | MCP tool `mcp/factory-report.ts:50` (`registerTool`); under Claude Code the hook sends it, `hooks/report.ts:184` (`PostToolUse`) | Executable `factory-report` (INS-87); the MCP tool becomes an adapter over it |
| `report_stage` reply, naming `factory-verify` at `verifying` and `pr` | in | Tool result, `mcp/factory-report.ts:17` (`VERIFY_HINT`) | The executable's stdout and exit code |
| `factory-verify` | out | Executable `hooks/verify.ts:83` (`main`); a sandbox has it on `PATH` from `lib/sandbox-image-build.ts:54` (`verifyWrapper`) | Unchanged executable; the evidence it recorded is readable as `evidence/<sha>.json` |
| `FACTORY_*` environment: `FACTORY_REPORTER`, `FACTORY_JOB_KEY`, `FACTORY_ATTEMPT`, `FACTORY_REPO`, set by `lib/report-identity.ts:37` (`codexReportEnv`), `FACTORY_SESSION_ID`, `FACTORY_STATE_DIR`, read by `lib/outbox.ts:16` (`stateDir`) | in | The MCP server's and the scripts' environment; without them, the branch name | One variable, `FACTORY_JOB_DIR`; the job's identity is a file in it |
| Hooks: session start and end, subagent start and stop, usage, turn stop | out | Claude Code hooks running `hooks/report.ts`, wired in `lib/target-wiring.ts:16` (`hooksFor`) | Unchanged executable `hooks/report.ts`, run by the harness |

What a thread must never do is part of the interface, and the factory holds it on its side too: it never merges, arms auto-merge, pushes to `main` or force-pushes, since a merge is the runner's alone (contract 4); and it never asks in the thread and waits, since nobody reads the thread, so a question travels only as `waiting` (contract 2).

## What an mcpfs mount must provide

To replace the job directory and the executables, a per-job mount at `$FACTORY_JOB_DIR` must:

- Serve every "in" file in the table, read-only, for this job alone: `issue.md`, `pack/`, `attempt.md`, `routing.json`, `images/`, `playbook.md`, `worker.md`, `messages/` and `evidence/`.
- Expose `factory-report` as an executable with `stageReportSchema` as its arguments, the reply on stdout, and a nonzero exit for a refused report; it must answer within mcpfs's 5 s, so it validates and queues, and the outbox delivers.
- Keep writes in executables, since the mount is read-only.
- Leave `factory-verify` and `hooks/report.ts` as plain executables outside the mount: a verify runs up to 20 minutes, and hooks belong to the harness.
- Need nothing else from the environment: the path is the job.
