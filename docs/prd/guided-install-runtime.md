# Guided Runtime Setup

Status: Confirmed for implementation

## Problem

The installer can report success while the console cannot start the selected agent, cannot identify its configured model, or shows different project lists across selectors. Project roots supplied through an environment variable also disappear when the console is restarted outside that shell.

## Goal

Guide users through selecting supported local agent CLIs, confirming their installation and sign-in state, choosing exact model identifiers, and saving Git project roots. The console must use the same canonical project list in every selector.

## Scope

- Initial CLI catalog: Codex CLI, Claude Code, WorkBuddy/CodeBuddy, Gemini CLI, OpenCode, and Qwen Code.
- Persistent sessions require a native adapter or a verified ACP launch.
- Preserve existing rules, permissions, and custom agent settings. WorkBuddy/CodeBuddy remains read-only and in plan mode.
- Persist canonical project roots in the console runtime config and expose one `/api/projects` catalog to all selectors.
- Report unavailable, unauthenticated, unsupported, unknown, and unconfigured states accurately.
- Do not invoke a model during discovery, setup checks, or local acceptance.

## Acceptance

- The installer inventories supported CLIs and only installs/configures platforms selected by the user.
- Selected platforms show verified executable/adapter status and the exact configured model ID; unknown authentication remains unknown.
- Six selected repository roots, including the control-plane checkout, survive restart and appear identically in every project selector.
- `doctor` reports each selected platform and project root separately and does not infer availability from a worker heartbeat.
- Unit, API, and browser regression suites pass; local acceptance exercises the real console without invoking a model.

## Out Of Scope

Public deployment, mobile binding, unrelated repositories, upstream kernel changes, and real model smoke calls.
