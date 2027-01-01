# Native Octop discovery proposal

Status: proposed; TeamAI does not yet discover or manage Octop. This is a first
slice for #1853, not a support announcement.

## Discovery contract

- Look up the native `octop` CLI on PATH. Treat finding an executable and finding
  an Octop home as separate observations. A missing CLI on PATH does not mean
  the native desktop app is absent.
- Use `OCTOP_HOME` when set to a non-empty value; otherwise use `~/.octop`.
  Do not infer an agent workspace from the current directory or choose an agent
  based on the contents of the home. Report the resolved path without creating it.
- Keep discovery read-only: no initialization, config writes, project binding,
  resource delivery, or ClawPro registration. Harness-based clients are out of scope.

The home convention is based on [Octop v1.0.2 source](https://github.com/TencentCloud/Octop/blob/v1.0.2/src/octop/infra/utils/paths.py).
The entry point for surfacing this information in TeamAI is an open review question.

## Acceptance checks for the implementation

| Fixture | Expected observation |
| --- | --- |
| Native CLI on PATH, no `OCTOP_HOME` | CLI found; home resolves under the current user's home. |
| Same CLI with two isolated absolute `OCTOP_HOME` values | Each run reports its own override, with no fallback to the other home. |
| Existing Octop home, no CLI on PATH | Home and CLI results remain distinct; no claim about desktop installation. |
| Override points to a nonexistent path | Report the path without creating it or falling back to the default. |

Compare fixture trees before and after discovery to confirm no writes. Issue
`#1853` already has a native-client report for initialization and agent creation
under an isolated home; that is not evidence of TeamAI discovery or skill delivery.

## Deferred

A separate skill-delivery slice should agree on explicit `agent_id` selection
before writing anything. Its acceptance checks are fresh-session invocation,
cross-agent isolation, and refusal to overwrite an existing skill. Rules, MCP,
models, hooks, and ClawPro identity mapping are not part of discovery.
