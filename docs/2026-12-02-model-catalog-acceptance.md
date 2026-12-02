# Model Catalog Acceptance, 2026-12-02

PR [#470](https://github.com/halfmoon82/multiagent-autoloop/pull/470) merged as `44b1eb4e701bb8c99c5917190f2c553b0040dcbd` after independent review of exact head `8822923fbe46258bd6384cc91aad5814db792551`.

## Behavior

- Claude model choices come from bounded ACP and SDK metadata discovery. SDK `resolvedModel` supplies exact versions; alias labels and concrete IDs remain distinct. Saved IDs outside partial catalogs retain support unknown. No inference prompt or binary-string version inference is used.
- Actual local UI shows `Sonnet 5.5 / claude-sonnet-5-5` selected and enabled, plus exact Opus, Haiku and Fable choices. Claude doctor now verifies the configured exact model IDs and authentication.
- WorkBuddy choices retain CLI names and credit multipliers. The installed ACP catalog reports HY4 Preview at x0.29, HY3 and DeepSeek Flash at x0.00; it does not report HY4 Flash Free. These are reported multipliers, not a permanent free-pricing guarantee.
- Every registered platform is visible in assignments. WorkBuddy is selectable for review after its three tiers are configured; read/plan permissions still exclude development, coordination and writable sessions with explicit reasons. Actual local UI confirms these states; existing role defaults were preserved.
- Concrete tier overrides preserve the selected CLI executable and plan flags. Without an override, registered ACP model arguments remain intact. A Claude alias acknowledgement must resolve to the requested exact ID for the same executable and session cwd before a prompt can be sent.

## Review And Tests

- Hub runs 18 and 20 independently reviewed the cumulative changes and all nine active ledger waivers. The first review found a P2 where untiered ACP sessions lost registered model arguments. Run 19 fixed it through the existing author worktree with eight RED/GREEN regressions. Final review found zero P0-P2 and independently verified eight manager-level correction cases.
- Final local full suite, executed serially: 2337 total, 2286 passed, 51 skipped, zero failures. A normal concurrent attempt hit a shared temporary CODEX_HOME symlink EEXIST and is retained as a failed attempt; source was not changed to obtain the serial result.
- Full local browser suite passed on the preceding source head. Final-head local DAG and admin regressions passed; final-head GitHub CI passed the complete unit/browser commands and CodeQL. An alternate in-repository TMPDIR browser attempt failed at DAG creation; the same DAG test passed with the default system temporary directory. An earlier uncached dependency download run was interrupted and is not counted as passing.
- The final reviewer passed 258 selected cases and eight independent correction cases. One loopback-listener doctor case was blocked by its sandbox and one Chromium case skipped; unrestricted parent tests and CI cover those limits. No reviewer aggregate-green claim is made.
- Known P3: adapters exposing models only through grouped config options or an uncategorized model selector fall back to manual entry/support unknown. No current registered adapter regression was established. This remains documented in the PR.

## Local Runtime And Limits

The service checkout was fast-forwarded to merged main. The verified local console listener was restarted with an absolute Node executable and checked from the surviving scheduler session; HTTP, process cwd and startup log were verified. The Hub was not restarted. Actual browser inspection confirmed the versioned choices, multipliers and assignment restrictions.

Temporary development/review rules were removed under the state lock after all task runs finished. The projects API again returns exactly the six configured canonical project roots. Detailed runtime configuration and evidence remain private outside the repository.

WorkBuddy authentication remains unknown and local doctor therefore retains one pending check. No real inference smoke test was performed, so model metadata, review eligibility and green source tests do not establish account inference entitlement. Issue [#458](https://github.com/halfmoon82/multiagent-autoloop/issues/458) remains open for that explicit acceptance limit. No release or remote deployment was performed.
