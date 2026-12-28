# AgentSmith — Hooks

> *"You hear that, Mr. Anderson? That is the sound of inevitability."*

AgentSmith ships **6 PowerShell hooks** under [`.claude/hooks/`](../.claude/hooks/), wired by [`hooks/hooks.json`](../hooks/hooks.json). They are the in-session, client-side complement to the daemon's server-side gates: lightweight, time-budgeted, and (where they gate a write) fail-closed on the invariant they protect. The authoritative enforcement still lives in the daemon ([ARCHITECTURE.md §9](../ARCHITECTURE.md#9-governance-enforcement-as-gv-18)); the hooks surface that enforcement at the Claude Code boundary.

**Source of truth:** the `.ps1` files plus the event→hook mapping in [`hooks/hooks.json`](../hooks/hooks.json), which the plugin ([`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json)) loads with `${CLAUDE_PLUGIN_ROOT}`. Two mirrors carry the same wiring with `$CLAUDE_PROJECT_DIR`: the repo-root [`hooks.json`](../hooks.json) (merged into user scope by `/smith:install`) and [`.claude/settings.json`](../.claude/settings.json) (project scope). Change all three together.

Use either the plugin or `/smith:install` in a given setup, not both: with both, each hook is wired twice.

| Hook | Claude event | Matcher | Enforces / does |
|------|--------------|---------|-----------------|
| [`agentsmith-doctor.ps1`](../.claude/hooks/agentsmith-doctor.ps1) | `SessionStart` | `*` | **N8 readiness (warn-only).** Verifies the `agentsmith` MCP is reachable — registered directly **or** fronted by `hydra_gateway` (mesh: gateway registered with Claude, agentsmith enrolled in `backends.json`) — plus constitution presence and sibling reachability. Config-file check (no multi-second probe). Always exits 0. |
| [`agentsmith-keymaker.ps1`](../.claude/hooks/agentsmith-keymaker.ps1) | `UserPromptSubmit` | `*` | **Keymaker gap surfacing.** Detects stub/missing `.claude/` artifacts in the active project and suggests scaffolding. Budget ≤500 ms wall-clock; reads the registry cache; silent on failure. |
| [`agentsmith-inspect.ps1`](../.claude/hooks/agentsmith-inspect.ps1) | `PreToolUse` | `Write\|Edit` | **N7 fail-closed.** Validates frontmatter on writes to `.claude/` artifacts (agents, skills `SKILL.md`, commands, …) before the write lands. Mirrors the Inspector schema gate at the edit boundary. |
| [`agentsmith-venom-cross-check.ps1`](../.claude/hooks/agentsmith-venom-cross-check.ps1) | `PreToolUse` | Hydra tools ([venom matcher](#tool-name-matchers)) | **N2 venom cross-check (informational).** Flags Hydra tool calls matching venom-shaped keywords (`deploy`, `push`, `migrate`, `mutate`, `propose_amendment`, `override`, `force`); placeholder bridge to the `cerberus-bridge` appeal protocol. The binding N2 enforcement is the daemon-side venom guard. |
| [`agentsmith-archivist.ps1`](../.claude/hooks/agentsmith-archivist.ps1) | `PostToolUse` | run finalize / evolution commit ([archivist matcher](#tool-name-matchers)) | **N6 decision logging.** Appends a decision-log entry to `~/.agentsmith/decisions.jsonl` for material lifecycle events (a run finalize or an evolution commit). |
| [`agentsmith-flush.ps1`](../.claude/hooks/agentsmith-flush.ps1) | `Stop` | `*` | **Session-end flush.** Writes a `{session_end}` marker into `~/.agentsmith/decisions.jsonl` so the ledger bounds the session (placeholder for a fuller flush). |

---

## Tool-name matchers

The same tool reaches a hook under one of three names, depending on how its server is mounted. Both MCP matchers accept all three, and are anchored so that they match whole names only.

| Form | Tool name |
|------|-----------|
| Direct | `mcp__<server>__<tool>` |
| Gateway | `mcp__hydra_gateway__<server>__<tool>` |
| Plugin gateway | `mcp__plugin_<plugin>_hydra_gateway__<server>__<tool>` |

```text
venom:     ^(mcp__hydra__.*|mcp__hydra_gateway__hydra__.*|mcp__plugin_[A-Za-z0-9_-]+_hydra_gateway__hydra__.*)$
archivist: ^(mcp__(hydra_gateway__|plugin_[A-Za-z0-9_-]+_hydra_gateway__)?(pp_harness__finalize_run|eights__evolution_commit))$
```

### Agent `tools:` lines stay direct-form

Decision: the `tools:` lines in [`.claude/agents/`](../.claude/agents/) name direct-form MCP tools only. No agent names a gateway tool, and the plugin declares no MCP servers of its own (no `.mcp.json`, no `mcpServers` in `plugin.json`), so installing the plugin does not rename the tools an agent asks for: direct names keep resolving wherever those servers are registered directly. Limitation: where a server is reachable only through `hydra_gateway`, its direct names do not resolve, and an agent that lists them does not get those tools.

---

## Event flow

```mermaid
%%{init: {'theme':'dark'}}%%
flowchart TD
    SS["SessionStart"] --> D["doctor.ps1<br/>N8 readiness (warn)"]
    UP["UserPromptSubmit"] --> K["keymaker.ps1<br/>gap surfacing"]
    PT["PreToolUse"] -->|"Write/Edit"| IN["inspect.ps1<br/>N7 fail-closed"]
    PT -->|"Hydra tools"| VC["venom-cross-check.ps1<br/>N2 informational"]
    PO["PostToolUse"] -->|"finalize_run / evolution_commit"| AR["archivist.ps1<br/>N6 decision log"]
    ST["Stop"] --> FL["flush.ps1<br/>session-end marker"]
```

> Hooks are warn-or-gate at the client edge; they never substitute for the daemon's fail-closed invariant checks. A passing hook does **not** imply a passing Inspector/venom/N8 verdict — that determination is made server-side.
