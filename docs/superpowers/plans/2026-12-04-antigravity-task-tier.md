# Antigravity Task Model Tier Plan

> **For agentic workers:** execute each step in order; the owner handles implementation and review.

**Goal:** Route Antigravity DAG task tiers through the local console ACP worker so each task sets and verifies its configured base model and thought level before prompting.

**Architecture:** Keep Antigravity's registered command as `agy acp`, but convert the generated task tier executors to `console-acp`. Install the same local worker plugin used by other console ACP executors when Antigravity task tiers are enabled. The existing `SchedulingSessionManager` then applies ACP model options, checks the returned values, and enforces the console permission matrix before task prompts.

**Tech Stack:** Node.js ES modules, node:test, local ACP worker plugin.

## Global Constraints

- Preserve `agy acp`; do not pass a CLI `--model` flag.
- Set and read back ACP `model` and `thought_level` before sending a task prompt; fail closed on mismatch.
- Keep design sessions in `plan` until the user approves the plan.
- Do not touch the deployed runtime worktree during implementation.
- Do not claim Hub task dispatch is verified until a controlled live task reports the selected model and expected result.

---

### Task 1: Route generated Antigravity task tiers through console ACP

**Files:**
- Modify: `src/platform-models.mjs`
- Modify: `src/platform-probe.mjs` only if the virtual Antigravity task executor needs a registered bridge adapter
- Create: `src/console-acp-plugin.mjs` to share plugin generation and registration paths without a module cycle
- Modify: `src/workbuddy-registration.mjs` to use the shared plugin generator
- Test: `test/platform-models.test.mjs`
- Test: `test/workbuddy-runtime-validation.test.mjs`

- [x] Add a regression asserting that saving Antigravity task tiers generates `console-acp` tier executors with the exact composite model ID, unchanged `agy acp` command, and an installed local worker plugin.
- [x] Run the targeted regression and confirm it fails because generated Antigravity tiers remain native `acp` and bypass the console worker.
- [x] Implement the smallest adapter and plugin-generation change that routes those tiers through the console worker while retaining the registered command and model.
- [x] Add an ACP worker regression asserting that a task tier splits `gemini-4-neon-high` into `model=gemini-4-neon` and `thought_level=high`, reads both values back, then prompts; mismatch must not prompt.
- [x] Run the targeted tests and confirm they pass.

### Task 2: Correct the Playbook and revalidate task dispatch

**Files:**
- Modify: `docs/install/playbook.md`
- Test: `test/install-e2e.test.mjs`

- [x] Correct the model wording: the configured tier identifier is the project-side combination of ACP base model and thought level; the ACP catalog reports the base model separately.
- [x] Preserve the install-order assertion by retaining its existing `确认 \`agy acp\` 握手` anchor.
- [x] Run `node --test test/install-e2e.test.mjs` and relevant model/worker tests.
- [x] Run a controlled Antigravity Hub task against the configured tier, verify expected output and reported model, and record only observed evidence.
- [x] Document the task verification gate and the console ACP model/permission behavior; update live evidence status only after the controlled task succeeds.
- [x] Run `git diff --check`, commit the scoped changes, open a PR, and resolve independent P0–P2 review findings before merging.

**Observed task evidence (2026-12-04):** Hub run `580` matched only `antigravity-tier-light` after the platform settings save. The task returned the expected read-only answer. ACP runtime validation recorded requested and reported model `gemini-4-neon-high`; management settings showed `fullAccess=true`. PR #668 merged at `4f87e6a`; the route cleanup needed to prevent duplicate legacy-tier dispatch merged in PR #671 at `95aa314`.
