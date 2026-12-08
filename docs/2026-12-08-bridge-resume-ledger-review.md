# PR #737: scheduling bridge migration ledger review

Rework for the P2 finding in [review comment](https://github.com/halfmoon82/multiagent-autoloop/pull/737#issuecomment-7507414425), against commit `a80f81f9fb773aa0346b66e7fc6d93c96677829c`.

The migration accepts a completed scheduling continuation from `console-session` to `hub-session` only when the reconstructed legacy launcher hash and the remaining binding fields match. The legacy transport option is used only to compare that prior binding; normal runtime evidence still uses the current registration fingerprint. Existing in-memory and persisted continuation tests also reject a changed launcher.

The original PR description reproduces `verdict=blocked`, `severity=P2`, with all ten entries below missing a waiver. These declarations address that omission; their reasons still require independent reviewer confirmation under `docs/review-severity.md`. This rework adds documentation only.

## Protected behavior

ledger-waiver: fix-tier-workbuddy-473 The exception runs after registered edit-worker launch resolution and preserves mode readback, permission callbacks, cancellation, completed-reply cleanup, and workspace identity. test/console-worker-identity.test.mjs and test/console-acp-worker.test.mjs guard those paths; model-table rendering and registration are unchanged.

ledger-waiver: decision-workbuddy-live-acceptance-20261202 Legacy fingerprint reconstruction only compares an existing completed scheduling binding. It does not create successful runtime evidence, change identity or permissions, or claim all models are authenticated or usable; test/workbuddy-runtime-validation.test.mjs retains exact-model and authentication-unknown checks. No real provider acceptance is claimed by this rework.

ledger-waiver: fix-workbuddy-runtime-validation-490 Normal runtimeValidationContext calls keep legacyConsoleTransport=false. Evidence reads and completion still use the current registration, executable identity, exact model, authentication generation, and six-hour expiry; reconstruction neither copies nor validates old proof. test/workbuddy-runtime-validation.test.mjs guards expiry, command/CLI/model invalidation, failure, and model/mode readback.

ledger-waiver: fix-scheduling-route-install-562 Only completed matching scheduling resumes gain the bridge-rename exception. Project validation, scheduling-event routing, prior session/load, permission handling, and rejection without a completed reply remain in place. test/configure-scheduling.test.mjs and test/console-acp-worker.test.mjs cover installation routing and continuation, including restart.

ledger-waiver: fix-antigravity-task-tier-dispatch-668 Effective launcher resolution and requested/reported model, thought-level, and permission-mode verification are unchanged. A changed effective launcher fails the reconstructed binding comparison. test/platform-models.test.mjs and test/workbuddy-runtime-validation.test.mjs retain tier dispatch, bridge generation, and model/mode guards; no old console-acp transport is re-registered.

ledger-waiver: fix-session-workspace-wiring-669 The full binding comparison retains project cwd, bridge target, model, and effective launcher identity, and still resolves the registered workspace before resume. test/session-workspace-binding.test.mjs and test/console-worker-identity.test.mjs guard project aliases, ACP worktree binding, permissions, and workspace exclusivity. Migration configuration, capacity, and DAG ownership are unchanged.

ledger-waiver: decision-v18-native-access-install-playbook-20261205 The exception changes continuation identity comparison only, after resolveWorkerLaunch. Native full-access capability, owner permission decisions, and design read-only guards remain with existing session execution. test/console-acp-worker.test.mjs and test/workbuddy-runtime-validation.test.mjs retain permission callbacks and normal/design mode checks; this PR grants no deployment or release authorization.

ledger-waiver: fix-card-delegate-project-fallback-706 runConsoleWorker still requires one consistent absolute scheduling project and preserves the event subject in rejection diagnostics. Card source-run project fallback and delegation entry points are unchanged. test/card-delegate.test.mjs and test/console-acp-worker.test.mjs guard project resolution and scheduling dispatch.

ledger-waiver: fix-hub-background-acp-696 hub-acp registrations and Hub-owned background dispatch remain intact. The legacy option reconstructs only the old comparison fingerprint; it does not route new tasks through console sessions or bypass registered command/model/workspace checks. test/hub-background-execution.test.mjs and test/workbuddy-runtime-validation.test.mjs guard backend execution, unresolved-permission failure, and current runtime evidence.

ledger-waiver: fix-worker-continuation-resume-714 All completed worker continuations still persist resumeBinding and thread session identity; non-scheduling relay and receipt-only repair logic are unchanged. test/console-acp-worker.test.mjs retains restart, card-delivery, bare-resume, receipt-repair, and identity-mismatch cases, and adds both in-memory and persisted bridge-rename cases with changed-launcher rejection.

## Reproduction

Use the complete PR diff file list and the actual GitHub PR body:

```sh
node scripts/ledger-review.mjs --root . --files-from <diff-file-list> --body-file <pr-body>
```

With the original description this exited 3. With all ten declarations in the PR body it exited 0 with `verdict=waived`; this verifies declaration coverage, not independent acceptance or real provider behavior.

## Validation

- `npm ci --cache ./outputs/npm-cache`: succeeded.
- `node --test test/ledger-review.test.mjs test/console-acp-worker.test.mjs test/acp-runtime-validation.test.mjs test/workbuddy-runtime-validation.test.mjs test/console-worker-identity.test.mjs test/configure-scheduling.test.mjs test/platform-models.test.mjs test/session-workspace-binding.test.mjs test/card-delegate.test.mjs test/hub-background-execution.test.mjs`: 242 passed, 3 skipped, 0 failed.
- The test command used `env -u CODEX_HOME`, with `TMPDIR` and `GIT_CEILING_DIRECTORIES` pointing to a dedicated directory under the main project's ignored `outputs/`. The first run used a temporary directory inside this detached worktree: 239 passed, 3 failed, 3 skipped because the existing card-delegation fixture treats the first `/.worktrees/` component as the project boundary. Moving only the fixture directory resolved those failures; no source or test code was changed.
- Skipped cases require the optional installed upstream application. Local full-suite, browser, and real provider acceptance were not rerun for this documentation-only rework.
