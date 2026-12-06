---
name: factory-issue
description: Write an issue the marshal-factory can work unattended, in the context-pack template (Goal, Acceptance, Files, Invariants, Pitfalls, Verify, Stages, Evidence). Use when the user wants to file, draft, or size a factory issue, or turn a bug report or feature idea into one.
---

# Factory issue

Turn what the user describes into an issue a factory run can finish without asking anything. The
template, what each section holds and how the factory reads it, is
`~/.local/share/marshal-factory/docs/context-pack.md`. Read it first; it wins over this file.

Work in the repository the issue is for. Ask the user only what the code cannot answer.

## 1. Triage

- Bug or feature? For a bug, get the reproduction: what was done, what happened, what should have.
- Write the acceptance check before anything else: what a reviewer runs or looks at to know it is
  done. If you cannot state one, the issue is not ready; say what is missing.

## 2. Investigate

- Read the code the change touches. Find each place by `path:line`, from the file, never from memory.
- Find the repo's rules (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, doc comments on what you touch)
  and quote the ones this change must keep, with their path, for Invariants.
- Note what would mislead a reader: a second caller, a test that passes either way, a cache. These
  are Pitfalls.
- Find the exact commands that prove it: the test script, the lint, the typecheck. These are Verify.

## 3. Write the issue

Use the template's headings in order. Goal, Acceptance, Files and Verify are required; a repo that
requires a brief holds an issue without them. Files is one line per change, `path:line — what
changes`. Verify is commands as typed. Leave out an optional section rather than fill it with filler.

## 4. Size it

When Files spans more than two layers (say schema, service, handler and view) or about six files,
propose Stages or split it into issues that each ship on their own.
Prefer splitting when a stage would be worth merging alone.

The factory builds each stage in a fresh implementer that starts from the pack and a short handoff,
so a stage is a build order step ending in a check, sized to finish well under 70 implementer turns:
one layer, or a few files that only make sense together. A stage that would not is two stages.

## 5. File it

Show the user the issue text and create it once they agree.

- **Linear:** create it with the Linear MCP in the factory's team. For a split, add a `blocks`
  relation from each issue to the one that depends on it, so the factory's backlog orders them.
- **GitHub:** `gh issue create --title ... --body-file ...`. For a split, add the dependency with
  `gh api -X POST repos/<owner>/<repo>/issues/<n>/dependencies/blocked_by -F issue_id=<blocking issue's id>`
  and also name the blocker in the body.

Add the factory label only when the user asks the factory to start it.
