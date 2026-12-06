# The session floor

What a factory subagent carries on its first turn before its brief does any work, what makes it up, and what `factory-implementer` cuts. Measured 2026-12-06 with Claude Code 2.1.330 by `bun scripts/session-floor.ts [--cwd <repo>]`.

The floor matters because every turn re-reads it. An implementer averages 112 turns, so each 10K tokens of floor is about 1.1M re-read tokens per job (Baseline B, INS-40..56).

## Method

Each variant runs `claude -p` in a repo, has it spawn one subagent whose prompt is "Reply OK", and reads the subagent's first-turn usage (`input + cache_creation + cache_read`) from its transcript under `~/.claude/projects/`. Hooks are off for the probe, so a repo wired to the factory does not report it as a factory session. The subagent runs on Opus. Repeated runs match to within a few tokens, so each number is one run.

## Results

compusud (`CLAUDE.md` is 39 KB):

| variant | first-turn tokens | Δ vs default | what it changes |
| --- | ---: | ---: | --- |
| default | 45,865 | 0 | every tool, every MCP server, plugins, skills, CLAUDE.md |
| tools | 21,945 | −23,920 | `tools: Bash, Read, Edit, Write, Grep, Glob` |
| tools+playwright | 28,656 | −17,209 | implementing tools plus the playwright server's tools |
| no-mcp | 44,451 | −1,414 | `--strict-mcp-config` |
| no-plugins | 45,772 | −93 | every enabled plugin off (pstack) |
| no-skills | 41,680 | −4,185 | `--disable-slash-commands` |
| no-claude-md | 28,745 | −17,120 | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` |
| **factory-implementer** | **22,573** | **−23,292** | `agents/factory-implementer.md` as shipped |
| floor | 5,454 | −40,411 | factory-implementer with no MCP, plugins, skills or CLAUDE.md |

marshal-factory (no `CLAUDE.md`):

| variant | first-turn tokens | Δ vs default |
| --- | ---: | ---: |
| default | 29,687 | 0 |
| tools | 5,764 | −23,923 |
| tools+playwright | 12,475 | −17,212 |
| no-mcp | 28,272 | −1,415 |
| no-plugins | 29,590 | −97 |
| no-skills | 24,481 | −5,206 |
| no-claude-md | 28,985 | −702 |
| **factory-implementer** | **6,387** | **−23,300** |
| floor | 5,694 | −23,993 |

A session launched by T3 adds about 2K more: a `general-purpose` probe measured 33,742 from a T3 thread and 31,700 from the CLI in the same worktree. That is T3's `t3-code` MCP server, and a `tools:` list drops it with every other MCP tool. With a 1.7K brief this accounts for the 52.8K INS-52's implementer started with (measured 47.9K for a `general-purpose` probe in compusud from the CLI, plus T3, plus the brief).

## What the 53K is

From the compusud default of 45.9K, by what removing it saves:

- **Built-in tool schemas, about 18K.** `tools:` saves 23.9K; MCP (1.4K) and the skill listing (4.2K) account for 5.6K of it, so the rest is the schemas of built-in tools an implementer never calls: Agent, Artifact, ToolSearch, Monitor, cron, worktree, notebook, web and plan-mode tools.
- **CLAUDE.md, about 17K.** compusud's 39 KB file plus `~/.claude/rules`. Its own issue cuts it.
- **Skill listing, about 4–5K.** The catalogue of skills the session could invoke. A `tools:` list without `Skill` drops it.
- **MCP servers, about 1.4K from the CLI and 2K more under T3.** Their tools are deferred, so only names and server instructions load. Small next to the built-in schemas.
- **Plugins, about 0.1K** beyond the skills and agents they list.
- **What stays, about 5.5K.** Claude Code's base system prompt, the six tool schemas, the environment block, and the agent's own body (about 0.6K). A subagent definition cannot drop the base prompt.

## What factory-implementer cuts

`agents/factory-implementer.md` lists only `Bash, Read, Edit, Write, Grep, Glob`, so it loads no MCP tools, no skill listing and no orchestration tools. Its floor is 22.6K in compusud and 6.4K in marshal-factory, under the 35K target in both. `factory-implementer-ui` adds `mcp__playwright` for work that changes a page, at 6.7K more.

Against `pstack:poteto-agent` (every tool) the cut is 23.3K a turn, about 2.6M re-read tokens per implementer at 112 turns, roughly $0.50 a job at the rates Baseline B used (inferred from the issue's $1.19 for 5.9M; not yet measured on a run). The next step down is compusud's CLAUDE.md: the same agent with no CLAUDE.md measures 5.5K.

poteto-agent's first action is reading poteto-mode's `SKILL.md` and the principle skills it points to, which then ride along in every later turn. factory-implementer ports the rules an implementer needs into its 0.6K body instead, and the lead still starts the brief with `worker.md`.

## Caveats

- `effort: high` in the agent file did not show in the subagent's recorded metadata, so the playbook tells the lead to pass the model and effort on the `Agent` call, as it already does from the pstack model sheet. The `model: opus` line did take effect.
- The numbers are first-turn context, not cost. Cache reads dominate later turns, so the saving scales with turn count, not with the first turn's price.
- A repo's MCP servers in `.mcp.json` only load once the workspace is trusted; compusud from `~/Projects` was untrusted, so its `factory-report` server is absent from those rows. It is one deferred tool.
