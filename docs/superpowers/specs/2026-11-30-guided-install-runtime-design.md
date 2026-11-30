# Guided Install Runtime Design

- Status: approved design.
- Date: 2026-11-30.
- Scope: extend the confirmed two-stage installation playbook and console runtime setup; implement after this document is reviewed.
- Related product contract: `docs/2026-11-26-agent-guided-release-prd.md`.

## Goal

Make a fresh or existing local Autoloop installation usable by guiding the user through choosing supported AI CLI platforms, installing and signing in to the chosen tools, confirming exact model identifiers, and selecting Git project roots. The console must retain that project configuration across restarts and use one canonical project list everywhere.

## Current Failure

The playbook checks only `codex` and `claude`, leaves existing `rules.json` unchanged, and does not persist project discovery roots. `AUTOLOOP_PROJECT_ROOTS` only affects the process that receives the variable. The top project filter is built from rules and activity, while session and DAG selectors read `/api/projects`. The platform discovery code excludes generic `command` agents, and current default role settings can refer to an unregistered `codex-full` execution agent. These different assumptions let installation appear successful while the UI shows incomplete projects or unavailable platforms.

## Design

### Platform catalog and user choice

The playbook begins with a read-only inventory of supported local CLI platforms and their executable, version, authentication status, model discovery capability, and session adapter. It presents only detected or installable supported choices and asks the user which platforms to use before installing software or changing provider authentication.

Initial support targets common local CLIs: Codex CLI, Claude Code, WorkBuddy/CodeBuddy, Gemini CLI, OpenCode, and Qwen Code. The support contract is capability based:

- A platform is available for persistent sessions only when it has a native adapter or a verified ACP implementation.
- One-shot command integrations may appear as rule executors but are not presented as persistent session platforms.
- Vendor installation and sign-in steps use official vendor sources. The playbook installs only platforms the user selected and reports platform terms, installation source, and required sign-in action before proceeding.
- Unsupported, missing, unauthenticated, or unverified adapters remain visibly unavailable with a specific reason. A platform being online in the Autoloop worker heartbeat does not by itself establish that it can be used by the console's session or model configuration.
- Adding another vendor later requires a catalog entry, adapter or command contract, model discovery contract, install/auth instructions, and automated coverage; it must not require hard-coded page-specific exceptions.

The playbook does not run a model request as an installation check. It verifies executable/version, non-interactive authentication status where the vendor exposes it, adapter handshake where available, and the exact model identifier against the vendor/adapter model catalog. Where a vendor exposes no machine-readable catalog, the playbook shows the documented exact model IDs and asks the user to select one. Credentials are never captured or printed.

### Agent registration and permissions

The installation process reconciles platform choices into `rules.json` without replacing user rules or unrelated agents. Existing IDs and customizations are preserved. Platform metadata distinguishes host platform, execution adapter, access level, and exact model ID.

WorkBuddy/CodeBuddy is registered through ACP only after the installed CLI passes an ACP handshake. Its access remains `read` and the CLI remains in `plan` mode unless the user separately changes that policy outside this installer. No installation step silently grants write or unrestricted access.

Codex platform defaults resolve to a real registered Codex executor. If a writable `codex-full` alias is required by existing policy defaults, installation creates or repairs only that alias from the detected Codex adapter while preserving the base `codex` entry and its access. Platform display groups aliases of the same host as one platform and reports the concrete executor selected for each role. An unavailable role reference is shown with its reason and blocks the claim that setup is complete.

### Exact model selection

For each selected platform, the playbook records the exact provider model identifier, not a family label such as “Codex Full” or “Sonnet”. Model choices come from the adapter's discovered catalog or a vendor-maintained catalog with an explicit source and date. User confirmation is required for the selected model and for each cost tier when tiering is enabled.

The console's platform/model page must show the configured identifier verbatim and distinguish `available`, `unauthenticated`, `unsupported`, `catalog unavailable`, and `not configured`. It must not infer that a model works solely because the CLI is online. A real model call is an optional end-to-end smoke check and requires separate confirmation before any potential quota or billing is incurred.

### Persistent project configuration

Selected absolute Git repository roots are stored in `AGENT_AUTOLOOP_HOME/config.json` as `projectRoots`; they are not process-only environment variables. Existing roots are retained unless the user explicitly removes them. The installer validates that every selected path exists and resolves to a Git root, deduplicates canonical paths, and writes atomically while preserving all other config fields and permissions.

The project discovery API is the canonical source for project selection throughout the console and mobile shell. The top project filter, new-session selector, DAG authorization selector, rule working-directory selector, project administration, and project-based model/rule generation all use the same project IDs and display labels. Project IDs are canonical absolute paths; names are labels only. Duplicate basenames remain distinct and receive a path qualifier in labels. Existing user rules whose project is not in the selected list remain readable and are reported as legacy/unconfigured; they are not silently deleted.

The user chooses specific repositories or parent roots in the installer. A broad home-directory scan is not the default. System directories, dependency caches, symlink traversal, worktrees, and backups are not auto-added; worktrees may be included only when the user explicitly selects them. The final selected roots are previewed before they are saved.

### Re-entry, failure, and security

The playbook remains idempotent. Each step has an observable check and repair path. It never overwrites existing platform settings, project roots, user rules, or unrelated config fields. Writes use a temporary file and atomic rename, with restrictive file modes preserved. It does not expose secrets in command arguments, logs, process listings, browser data, or chat.

Installation is complete only when all selected platforms meet their declared adapter/auth/model checks, platform settings have no unresolved selected role, the chosen exact model IDs are saved, `/api/projects` returns the configured canonical repositories, and every project selector displays the same set. Local `doctor` reports each check separately so unavailable optional platforms do not masquerade as installed or block a valid setup using other selected platforms.

## User Interaction

The local setup flow groups choices to stay within the existing installation interaction budget where possible:

1. User chooses which supported platforms to install or configure.
2. User completes any vendor sign-in or external authorization in the vendor's own UI/terminal.
3. User confirms exact model IDs and optional cost-tier assignments.
4. User reviews and confirms the canonical Git repository list.

The existing upstream-kernel acquisition and hidden credential entry remain governed by the confirmed install PRD. Stage-two domain, Cloudflare, and public deployment choices remain outside this design. Real model calls are not required for local setup and require separate approval.

## Implementation Boundaries

- Modify the installer playbook, concise human setup entry, configuration loading/validation, platform discovery and status, project API/selection plumbing, `doctor` checks, and focused unit/API/browser tests.
- Do not change mobile binding payloads, public access behavior, pricing assumptions, or default WorkBuddy write permissions.
- Do not modify the upstream Autoloop kernel or distribute its source.
- Preserve the existing two-stage install and its credentials/security rules.
- Create a pull request for the implementation. After independent review, merge only when P0–P2 findings are resolved and the repository review-claim procedure authorizes the exact reviewed commit.
- Apply the same configuration contract to the current machine's five selected business repositories, this control-plane repository at `/Users/smy/Documents/Codex/multiagent-autoloop`, and chosen installed platforms only after implementation and validation. Do not add unrelated repositories, implementation worktrees, or backups.

## Verification

- Unit and API tests cover persistent project roots, atomic config preservation, canonical path IDs, duplicate basenames, adapter availability reasons, exact model IDs, and mapping of platform roles to actual registered executors.
- Browser regression proves the top project filter, session selector, DAG authorization selector, and rules form expose the same project set and preserve a selected path across refresh.
- Playbook checks cover selected-platform-only installation, unauthenticated and unsupported CLI states, ACP handshake failure, missing model catalogs, interrupted/repeated setup, and no model invocation.
- `node scripts/doctor.mjs --phase local` verifies the installed configuration without requiring stage-two public access.
- Local-machine acceptance confirms the selected platform executables and auth status, exact saved model IDs, and equality of project paths across all UI/API selectors. Any provider for which authentication cannot be checked non-interactively is labeled `needs user sign-in verification`, not `available`.

## Open Implementation Decisions

- Exact vendor install commands and auth-status commands must be verified against the supported CLI versions before the playbook documents them.
- ACP handshake support must be verified per CLI/version; a help flag or worker heartbeat is insufficient evidence.
- Whether a provider exposes a stable model catalog is a per-platform capability, not a global assumption.

