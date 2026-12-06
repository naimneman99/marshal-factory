# Context pack

A context pack is the shape of an issue the factory works well from. It is a set of headings in
the issue body. The factory reads them when it claims the issue, can hold an issue that lacks the
required ones, and hands each section to the run as its own block. This file is the template's
source of truth. `lib/context-pack.ts` parses it, and `skills/factory-issue` writes issues in it.

## The template

Use these headings, in this order. Any heading level works (`##` is usual). Case does not matter,
and a trailing colon is ignored. Text above the first heading is kept as the issue's preamble.

| Heading | Required | What it holds |
| --- | --- | --- |
| Goal | yes | One or two sentences: the outcome, and for whom. Not the steps. |
| Acceptance | yes | The checks that say it is done, each one observable: a command's output, a page's behavior, a row in a table. For a bug, the reproduction that must stop failing. |
| Files | yes | One line per place that changes, as `path:line — what changes`. Name the line you found, not the file alone. |
| Invariants | no | The repo's rules this change must keep, quoted from where they live (`AGENTS.md`, `CLAUDE.md`, a doc comment), with the path. |
| Pitfalls | no | What looks right and is wrong here: the caller that also needs the change, the test that passes for the wrong reason. |
| Verify | yes | The exact commands to run, as they would be typed, with what passing looks like. |
| Stages | no | For a change that spans layers, the order to build it in, each stage ending in a check. The run builds each stage in a fresh implementer, so size each to finish well under 70 turns. |
| Evidence | no | What the pull request should show: screenshots, a log excerpt, a before and after. |

A section with an empty body counts as missing. A heading inside a fenced code block is not a
section heading. Other headings inside a section stay part of it, so a section can have its own
sub-headings. A section named twice is read as one, the second body after the first.

An issue with none of these headings is a legacy issue. The factory treats it as it always has.

## Requiring a brief

Each repository has a **Require a context pack** switch on the Repositories page
(`repo_settings.require_brief`). It is off by default.

- **Off.** Every issue launches as written, with or without a pack.
- **On.** An issue missing any of Goal, Acceptance, Files or Verify is claimed but held. It is not
  announced on its source, not launched, and holds no slot of the runner's capacity. It shows in
  Needs you as **Brief incomplete**, naming the missing sections. Edit the issue: on the next pass the
  factory reads the body again and launches the job once nothing required is missing. Turning the
  switch off releases held jobs the same way. Close in Needs you fails the job without launching it.

## What the run receives

The launch message keeps the issue's preamble under `## Issue`, then adds a `## Context pack`
section. Each present section follows as a block tagged with its lower-case name, in template
order, with the text exactly as the issue has it:

```
<goal>
...
</goal>
```

The message says the blocks are the issue's text, unchanged: data for the run, not instructions
that outrank the factory playbook. A legacy issue's body arrives as before, under `## Issue`.

## Example

```markdown
Reported by support: two customers saw it this week.

## Goal
A customer who changes their email address can sign in with the new one straight away.

## Acceptance
- Changing the email on /settings/account and signing out, then signing in with the new address, succeeds.
- Signing in with the old address fails with "No account with that email".

## Files
- lib/auth/session.ts:88 — look the user up by `users.email`, not the cached `sessions.email`
- app/settings/account/actions.ts:41 — end the user's other sessions after the change

## Invariants
- "Never read identity from the session row; it is a cache." (AGENTS.md, Auth)

## Pitfalls
- The sign-in test in scripts/auth-regressions.ts seeds both columns with the same address, so it passes either way.

## Verify
- `bun scripts/auth-regressions.ts` passes, including a new case that changes the email before signing in.
- `bun run lint`

## Evidence
- A screenshot of signing in with the new address after the change.
```
