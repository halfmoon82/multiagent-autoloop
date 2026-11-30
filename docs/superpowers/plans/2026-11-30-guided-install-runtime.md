# Guided Install Runtime Implementation Plan

> **For agentic workers:** Execute this plan through the user's requested existing Autoloop console dispatch. The scheduled worker owns implementation in the isolated worktree; the parent owns independent review, runtime cleanup, PR delivery, and any authorized merge.

**Goal:** Guide local installation of selected mainstream AI CLI platforms with exact model IDs, persist selected Git roots, and make every console project selector use the same canonical repository list.

**Architecture:** Extend runtime config with persistent project roots while preserving the existing `AUTOLOOP_PROJECT_ROOTS` compatibility path. Make `/api/projects` the canonical selector source and use canonical absolute paths as IDs. Add explicit platform capability/auth/model states, reconcile selected platform executors without overwriting custom rules, and update the install playbook and doctor checks to verify the resulting state without invoking a model.

**Tech Stack:** Node.js 24 ESM, built-in `node:test`, browser regression scripts using Playwright, Autoloop local Hub and console APIs, Markdown install playbook.

## Global Constraints

- Initial CLI catalog: Codex CLI, Claude Code, WorkBuddy/CodeBuddy, Gemini CLI, OpenCode, and Qwen Code.
- Persistent sessions require a native adapter or a verified ACP handshake; one-shot commands are not presented as persistent-session platforms.
- WorkBuddy/CodeBuddy stays `read` with CLI permission mode `plan`; no implicit permission escalation.
- Do not make a model request during installation or validation.
- Preserve existing rules, agents, settings, and config fields unless the user explicitly selects a change.
- Store selected project roots in `AGENT_AUTOLOOP_HOME/config.json`; project selection IDs are canonical absolute paths.
- Keep the existing two-stage install, secret handling, public access, and APK binding contracts unchanged.
- Use Red → Green → Refactor for behavior changes; every code behavior change must have a test that failed first.
- Use a task-specific temporary Autoloop rule to dispatch into the isolated worktree; save and restore the original rules and console process settings after dispatch is complete.
- The permanent console project is the control-plane main checkout at `/Users/smy/Documents/Codex/multiagent-autoloop`; implementation runs in its temporary `.worktrees/guided-install-runtime` child worktree, which is not a permanent project.
- Create a PR; independently review the exact proposed merge commit; resolve all P0–P2 findings; merge only through `scripts/review-claim.mjs` after the review claim validates that commit.

---

### Task 1: Persistent Project Roots

**Files:**
- Modify: `src/config.mjs`
- Test: `test/config.test.mjs`
- Modify: `src/projects.mjs`
- Test: `test/projects.test.mjs`

**Interfaces:**
- `loadConsoleConfig(root)` returns `projectRoots` with persisted `config.json.projectRoots` first, then compatible environment roots, then `projectsRoot` if not already present.
- `discoverGitProjects({ roots, rules })` returns one project per canonical Git path; it does not discard a same-basename project.

- [ ] **Step 1: Write failing config tests**

Add cases to `test/config.test.mjs` that load a temporary config containing two `projectRoots`, preserve paths containing spaces, append an environment root without duplicates, and preserve the existing `projectsRoot` discovery behavior.

- [ ] **Step 2: Run RED**

Run: `node --test test/config.test.mjs`

Expected: the new persisted-root assertions fail because `loadConsoleConfig` currently reads only `AUTOLOOP_PROJECT_ROOTS`.

- [ ] **Step 3: Write failing discovery tests**

Add a fixture with two repositories that share basename `repo` and assert both canonical paths are returned, plus a duplicate-path fixture that asserts one result.

- [ ] **Step 4: Run RED**

Run: `node --test test/projects.test.mjs`

Expected: the same-basename assertion fails because `dedupeShallowest` currently drops all but one repository per name.

- [ ] **Step 5: Implement minimal config and discovery behavior**

In `src/config.mjs`, read `config.projectRoots` only when it is an array of strings, canonicalize each with `path.resolve`, merge environment roots without duplicate canonical paths, and retain the current `projectsRoot` inclusion. In `src/projects.mjs`, deduplicate only by canonical path and sort by display name then path.

- [ ] **Step 6: Run GREEN**

Run: `node --test test/config.test.mjs test/projects.test.mjs`

Expected: all new and existing assertions pass; existing callers that pass explicit roots continue to work.

### Task 2: One Project Catalog Across Selectors

**Files:**
- Modify: `public/app.mjs`
- Modify: `public/dag-app.mjs` only if a display disambiguator is needed
- Modify: `public/rule-form.mjs`
- Modify: `src/rules.mjs` only if server-side canonical path validation needs a helper
- Test: `test/browser.spec.mjs`
- Test: `test/projects.test.mjs` or a focused rule-form/API test if needed

**Interfaces:**
- `state.projects` from `GET /api/projects` supplies options to the top filter, session selector, DAG authorization selector, and rule `cwd` selector.
- Each option value is `project.path`; each option label is `project.name`, with a parent-path qualifier when basenames collide.
- Filter comparisons resolve selected path IDs to project names only for legacy Hub runs/cards that report a name.

- [ ] **Step 1: Write a failing browser fixture**

Extend `test/browser.spec.mjs` to include two same-name repositories and assert the top filter, new-session project selector, DAG authorization selector, and rule form each contain the same two absolute path values. Assert both remain selected by path after a refresh.

- [ ] **Step 2: Run RED**

Run: `node test/browser.spec.mjs`

Expected: the top filter lacks idle projects and collapses duplicate names while session/DAG selectors already use `/api/projects`.

- [ ] **Step 3: Implement the shared selector source**

Change `syncProjectFilter()` in `public/app.mjs` to build options from `state.projects`, use canonical paths as values, preserve the selected path, and continue to include path-backed legacy rule/run/card/session projects only when no catalog path matches. Update the project filter matcher to accept path values and legacy project names. Make `public/rule-form.mjs` use the same project list for `cwd` and retain a safe legacy value for an existing rule outside the catalog.

- [ ] **Step 4: Run GREEN**

Run: `node test/browser.spec.mjs`

Expected: all browser assertions pass, including consistent path values and selection retention after refresh.

- [ ] **Step 5: Check mobile/API compatibility**

Run: `node --test test/projects.test.mjs test/mobile-project-filter.test.mjs test/scheduling-sessions-api.test.mjs`

Expected: `/api/projects` and mobile project summaries retain canonical path IDs and existing session/rule APIs continue to accept project paths.

### Task 3: Platform Capability and Model Status

**Files:**
- Modify: `src/platform-models.mjs`
- Modify: `src/rules.mjs` only to improve registration validation wording or model status metadata
- Modify: `public/admin-platform-models.mjs`
- Test: `test/platform-models.test.mjs`
- Test: `test/browser-admin.spec.mjs`

**Interfaces:**
- Platform API entries expose `id`, `name`, `use`, `access`, `sessionCapable`, `availability`, `authStatus`, `defaultModel`, `models`, and an explanatory `unavailableReason` when required.
- A platform marked available for persistent sessions has a registered native adapter or a verified ACP launch command. A worker heartbeat alone does not set availability.
- Host aliases such as `codex` and `codex-full` map to one platform, while each role reports its concrete registered executor.

- [ ] **Step 1: Write failing platform tests**

In `test/platform-models.test.mjs`, cover: generic command excluded from session platforms; verified ACP command included; absent executable/failed handshake marked unavailable; exact model IDs retained; WorkBuddy/read/plan remains non-writable; codex aliases map to one host; and unresolved role executor is not displayed as a working platform.

- [ ] **Step 2: Run RED**

Run: `node --test test/platform-models.test.mjs`

Expected: capability/auth states and failure reasons are absent, and tests for the chosen adapter status contract fail.

- [ ] **Step 3: Implement explicit capability states**

Add a small platform adapter registry in `src/platform-models.mjs` for the approved initial catalog: Codex CLI, Claude Code, CodeBuddy, Gemini CLI, OpenCode, and Qwen Code. Each entry declares executable detection, version check, auth check where supported, model discovery method, and adapter kind. Return `unknown` rather than `available` whenever an auth check or ACP handshake cannot be completed. Do not execute a prompt or model request during discovery.

- [ ] **Step 4: Map role executors to actual agents**

Resolve platform defaults using only registered agents. Keep `codex` and `codex-full` as aliases for one Codex host; create or repair `codex-full` only through the installer reconciliation path, preserving `codex` settings and permissions. Keep WorkBuddy/CodeBuddy `access: "read"` and append `--permission-mode plan` in its ACP command.

- [ ] **Step 5: Show exact model IDs and reasons in the admin view**

Update `public/admin-platform-models.mjs` to render exact identifiers from each discovered catalog and distinguish unauthenticated, unsupported, catalog-unavailable, and unconfigured states. Preserve unknown existing model strings visibly and require an explicit user choice before replacing them.

- [ ] **Step 6: Run GREEN**

Run: `node --test test/platform-models.test.mjs`

Expected: tests pass with real platform discovery functions exercised against temporary executable scripts and injected catalogs.

- [ ] **Step 7: Run admin browser regression**

Run: `node test/browser-admin.spec.mjs`

Expected: model names remain exact, availability labels are accurate, unavailable choices are disabled, and existing save behavior remains intact.

### Task 4: Install, Login, and Local Doctor Guidance

**Files:**
- Modify: `docs/install/playbook.md`
- Modify: `README.md`
- Modify: `docs/setup.md`
- Modify: `src/doctor.mjs`
- Test: `test/doctor.test.mjs`
- Test: `test/install-e2e.test.mjs`

**Interfaces:**
- Stage one lists the six initial supported CLI platforms and lets the user select platforms before installation or sign-in changes.
- The playbook records only exact model IDs from detected/documented catalogs and asks the user to confirm once per selected platform, including optional tier IDs.
- Doctor local checks report each selected platform and configured Git project separately; optional unselected platforms do not fail setup.

- [ ] **Step 1: Add failing doctor cases**

Add temporary-home tests for selected executable missing, unauthenticated provider, unknown auth status, unsupported ACP, missing model catalog, exact model mismatch, and success without model invocation.

- [ ] **Step 2: Run RED**

Run: `node --test test/doctor.test.mjs test/install-e2e.test.mjs`

Expected: doctor currently has no selected-platform or model-ID checks and the new assertions fail.

- [ ] **Step 3: Implement read-only provider checks**

Extend `src/doctor.mjs` to consume platform capability metadata produced by `src/platform-models.mjs`. Run only version/auth/help/ACP-handshake probes with timeouts and bounded output. Redact all command output that could contain credentials. Never call the provider with a prompt.

- [ ] **Step 4: Update the playbook**

Replace the `command -v codex; command -v claude` only flow in `docs/install/playbook.md` with a selected-platform inventory, official install/login guidance for the six supported CLIs, explicit unsupported/unknown states, model-ID confirmation, and project-root preview/save steps. Preserve upstream kernel consent, hidden secret entry, interaction budget where feasible, and all stage-two boundaries. Update `README.md` and `docs/setup.md` to point to the revised setup.

- [ ] **Step 5: Run GREEN**

Run: `node --test test/doctor.test.mjs test/install-e2e.test.mjs`

Expected: doctor reports the new states without leaking fixture secrets and repeated playbook checks remain idempotent.

### Task 5: Local Machine Configuration and Acceptance

**Files:**
- Modify user runtime only: `/Users/smy/.agent-autoloop/config.json`
- Modify user runtime only if needed: `/Users/smy/.agent-autoloop/rules.json`, with a backup and restoration record for the temporary dispatch rule
- No changes to user project source trees

**Interfaces:**
- Persist the five user-selected business repository roots plus the control-plane main checkout: `/Users/smy/Documents/ChatGPT/FDE`, `/Users/smy/Desktop/MCP A2A`, `/Users/smy/Desktop/自媒体主动获客/ai-marketing-platform`, `/Users/smy/Desktop/CFO/黑客松/ActionLoop_MCP`, `/Users/smy/Desktop/CFO`, `/Users/smy/Documents/Codex/multiagent-autoloop`.
- Select only platforms already installed or explicitly selected by the user. Preserve each CLI's current permission boundary and exact model config.

- [ ] **Step 1: Back up and atomically persist the six canonical paths**

Preserve the current `config.json`, add the five `projectRoots` paths, retain all other keys and restrictive file permissions, and write using temporary-file-plus-rename.

- [ ] **Step 2: Configure selected installed platforms**

Use provider version/auth/model checks. Reconcile Codex, Claude Code, and WorkBuddy/CodeBuddy only if their existing CLI state proves they are installed and signed in. Keep WorkBuddy in `plan/read`. Use current exact model IDs when already configured; if a provider has no configured exact model ID and exposes multiple candidates, pause once for the user's selection before saving it.

- [ ] **Step 3: Verify the live console after restart**

Restart only the console process identified by cwd and listener on port `50761`, with `AGENT_AUTOLOOP_HOME=/Users/smy/.agent-autoloop`. Query `/api/projects`, `/api/session-platforms`, and `/api/admin/platform-models`; verify the six canonical paths and platform/model statuses.

- [ ] **Step 4: Verify selector equality**

Use the browser to confirm top filter, new-session, DAG authorization, and rule selectors have identical canonical project values after refresh. Do not invoke a model as part of verification.

### Task 6: Console Dispatch and Temporary Runtime Cleanup

**Files:**
- Temporary runtime addition: one task-specific rule in `/Users/smy/.agent-autoloop/rules.json`
- Temporary console project root: the exact implementation worktree path; remove it after dispatch, retaining only the control-plane main checkout as the permanent project
- Evidence: save pre-change hashes and backup outside the repository

**Interfaces:**
- Event type `guided-install-runtime.dev` maps to registered `codex` with `access: "edit"` and the exact worktree `cwd`.
- No change is made to the existing `试一下` rule or its route.

- [ ] **Step 1: Preflight rule and project scope**

Read the exact current `rules.json`, verify `agent-autoloop check`, confirm the isolated worktree path is a Git root, then prepare a backup and record SHA-256 of the original files.

- [ ] **Step 2: Add and validate a single temporary task rule**

Append a rule matching `guided-install-runtime.dev`, targeting `codex`, with the approved implementation contract and the exact worktree `cwd`. Run `agent-autoloop check` before saving and use atomic replacement. Do not include secrets or the user's private credentials in the prompt.

- [ ] **Step 3: Dispatch and monitor**

Emit one task event through the existing Autoloop CLI/console, confirm the Hub run is assigned to `codex`, and monitor its status/hand-off evidence. The scheduled worker must write only inside the approved worktree and return test, diff, and commit evidence.

- [ ] **Step 4: Restore temporary state**

After the worker is stopped and its run is terminal, remove only the exact temporary rule and temporary discovery root, preserving any concurrently added user changes. Verify the original `试一下` rule still routes to `codex` and verify the post-task config/rules hashes apart from the intentionally persistent five project roots.

### Task 7: Independent Review, PR, and Conditional Merge

**Files:**
- Pull request contains only implementation worktree files and the approved spec/plan updates.
- Review claim state is managed by `scripts/review-claim.mjs`.

- [ ] **Step 1: Verify implementation delivery**

Inspect worker delivery, complete cumulative diff, targeted test evidence, `npm test`, `npm run test:browser`, `git diff --check`, and release/doctor checks required by the repository. Keep unrelated baseline failures distinct from task regressions.

- [ ] **Step 2: Push and open the PR**

Push the feature branch and create a PR to the verified stable branch. Include design, implementation summary, commands actually run, platform support limitations, local acceptance results, and any P3-only follow-up items.

- [ ] **Step 3: Claim and independently review the exact PR head**

Claim with `node scripts/review-claim.mjs claim --pr <号> --holder codex-<唯一会话标识>` before reviewing. Review the full diff as a non-author, verify each P0–P2 against the review-severity rules, and record the reviewed commit SHA. The CLI has no `claim --help` mode.

- [ ] **Step 4: Resolve blocking findings and re-review**

For each P0–P2, send a precise rework request through the existing task dispatch, wait for the same worktree to update, rerun affected tests, and review the new exact head. Do not merge while any P0–P2 remains open.

- [ ] **Step 5: Merge only through the review-claim command**

If and only if the independent review claim still binds to the exact current PR head and P0–P2 count is zero, run the repository-approved `scripts/review-claim.mjs merge` command. Never merge directly with `gh pr merge`. If the claim or SHA no longer matches, stop and re-review the new head.

- [ ] **Step 6: Verify and close**

Verify the PR's merged state and merge SHA through GitHub, attach the PR to this task, preserve task evidence, and report any P3 findings without treating them as blockers.

## Plan Self-Review

- Spec coverage: platform choice/install/auth, exact model IDs, persistent project roots, selector consistency, WorkBuddy permission boundary, Codex executor aliases, local-machine acceptance, scheduled implementation, independent review, and conditional merge are each assigned to a task.
- Scope: public deployment, APK binding, upstream kernel distribution, actual model calls, user project source modifications, and unrelated repositories remain out of scope.
- Runtime safety: the plan preserves the original trial rule and calls out exact backups, atomic writes, temporary rule cleanup, and concurrent user-change preservation.
- Verification: every behavior change begins with a failing test; implementation and merge evidence are tied to the exact worktree/PR head.
