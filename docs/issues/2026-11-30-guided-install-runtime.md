# GitHub Issue Map: Guided Runtime Setup

Epic: #457

| Work item | GitHub issue | Purpose |
| --- | --- | --- |
| `pr-review-and-merge` | #459 / PR #460 | Publish the completed implementation, dispatch an independent review, and merge only through `review-claim.mjs` after P0-P2 are clear. |
| `local-machine-acceptance` | #458 | Persist the six selected project roots and verify selected platform/model states after the implementation is merged. |

The implementation source is `docs/superpowers/specs/2026-11-30-guided-install-runtime-design.md` and `docs/superpowers/plans/2026-11-30-guided-install-runtime.md`. No native DAG run is active: the current controller cannot attach its review role to an existing PR and merges accepted DAG PRs itself. Use the ordinary console review dispatch and repository `review-claim.mjs` merge flow for this delivery.
