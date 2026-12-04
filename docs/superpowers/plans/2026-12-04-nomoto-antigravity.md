# NoMoTo Antigravity Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Antigravity as a discovered ACP platform and expose default-on per-platform full-access settings for console sessions only where the existing console permission checks remain authoritative.

**Architecture:** Resolve the local `agy` executable and represent Antigravity as a virtual platform until the administrator saves a configuration that needs it. Store full-access choices separately from model tiers in `platform-models.json`; pass the effective setting through `sessionLaunch` and apply a verified platform mode before the first prompt. Keep `decideByKind` and the permission audit as the final control path, with Plan Mode taking precedence before design approval.

**Tech Stack:** Node.js 24, native ES modules, ACP SDK, browser-native JavaScript, Node test runner, Playwright.

## Global Constraints

- Use Antigravity CLI `agy acp`; do not add a second conversation protocol.
- Do not execute Google login, logout, or credential migration from the console.
- Do not read, copy, or log Antigravity credential contents.
- Do not use `--dangerously-skip-permissions` or an equivalent mode to bypass mandatory console security and authorization checks.
- Platform page GET and probes remain read-only; persist platform registration and settings only after explicit administrator save.
- Per-platform full access defaults to enabled only when the platform capability is verified; unsupported or unknown platforms remain in safe mode and do not show the toggle.
- Full access affects future console normal sessions and design sessions after plan approval; unapproved design sessions stay in `plan` mode.
- Full-access settings do not change Hub workers, scheduled rules, or `rules.json` execution permissions.
- Every ACP tool permission request must still pass the console `decideByKind` matrix and audit path before the agent receives a decision.
- Model and mode values must be reported and read back exactly before the first prompt; failure closes the session without fallback to an unverified mode.
- Use temporary directories and fake ACP agents for tests. Do not start a real Antigravity prompt as part of automated verification.

---

## File Structure

- `src/platform-probe.mjs`: resolve and probe `agy`; report executable, ACP, and authentication evidence without reading credentials.
- `src/platform-models.mjs`: discover the virtual Antigravity platform, materialize it only on explicit save, expose capability-gated full-access defaults, and pass the effective mode through `sessionLaunch`.
- `src/acp-probe.mjs` and `scripts/probe-acp.mjs`: preserve structured ACP metadata/errors needed to distinguish unauthenticated from unknown and discover exact model/mode IDs.
- `src/model-catalog.mjs`: convert Antigravity ACP model metadata to the existing exact-ID catalog shape.
- `src/scheduling-session.mjs`: apply safe/default/full-access ACP modes before prompt while retaining the existing permission callback and design approval gate.
- `public/admin-platform-models.mjs`: add per-session-platform full-access switches and the explanatory warning; preserve absent-value defaults and saved false values.
- `test/platform-probe.test.mjs`, `test/probe-acp.test.mjs`, `test/model-catalog.test.mjs`, `test/platform-models.test.mjs`: cover executable discovery, evidence, catalog, settings, save behavior, and session launch selection.
- `test/scheduling-session.test.mjs`, `test/session-permission-matrix.test.mjs`: cover mode application, permission callback routing, Plan Mode precedence, and fail-closed cleanup.
- `test/browser-admin.spec.mjs`: cover per-platform switches, default-on display, unsupported state, warning text, save payload, and explicit off persistence.
- `docs/architecture.md`: document Antigravity discovery and full-access ownership after behavior is implemented.

## Task 1: Discover Antigravity and its ACP metadata

**Files:**
- Modify: `src/platform-probe.mjs`
- Modify: `src/platform-models.mjs`
- Modify: `src/acp-probe.mjs`
- Modify: `scripts/probe-acp.mjs`
- Modify: `src/model-catalog.mjs`
- Test: `test/platform-probe.test.mjs`
- Test: `test/probe-acp.test.mjs`
- Test: `test/model-catalog.test.mjs`
- Test: `test/platform-models.test.mjs`

**Interfaces:**
- Add `antigravityAgent({ env, worker })`, returning `null` when `agy` is not executable and otherwise `{ name: 'Antigravity', worker, use: 'acp', command: [absoluteAgyPath, 'acp'], access: 'edit' }`. Obtain `worker` from the existing writable AI executor selected as the platform template; do not invent a Hub worker ID.
- Extend platform discovery to include that candidate only when no registered agent already represents the same `agy acp` host.
- Normalize ACP `session/new` model rows through `metadataModels`; preserve exact `modelId` and never infer aliases.
- Return authentication evidence as `authenticated | unauthenticated | unknown`; only an explicit authentication-required ACP response may produce `unauthenticated`.

- [ ] **Step 1: Add executable resolution test**

```js
test('Antigravity candidate uses the resolved agy executable and ACP args', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-discovery-'));
  try {
    const bin = path.join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const agy = path.join(bin, 'agy');
    writeFileSync(agy, '#!/bin/sh\nexit 0\n');
    chmodSync(agy, 0o755);
    const env = { HOME: root, PATH: bin };
    const agent = antigravityAgent({ env, worker: 'w' });
    assert.deepEqual(agent.command, [agy, 'acp']);
    assert.equal(agent.use, 'acp');
    assert.equal(agent.worker, 'w');
    assert.equal(antigravityAgent({ env: { HOME: root, PATH: '' }, worker: 'w' }), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run the focused test and confirm it fails**

Run: `node --test test/platform-models.test.mjs`
Expected: FAIL because `antigravityAgent` and virtual discovery are not implemented.

- [ ] **Step 3: Implement virtual platform discovery**

Use the existing `resolveExecutable` fallback paths for `agy`. Do not add a platform row when the executable is missing. If `rules.json` already contains the same executable with `acp` args, group that registration instead of creating a duplicate platform.

- [ ] **Step 4: Add fake-ACP metadata and auth tests**

Test initialize failure, explicit `Authentication required`, successful session metadata, exact model IDs, and absence of credential values in returned evidence. Use the existing fake subprocess pattern in `test/probe-acp.test.mjs`; do not invoke the real `agy` binary.

- [ ] **Step 5: Implement bounded ACP evidence and model catalog handling**

Preserve the current timeout, child-process cleanup, evidence length limits, and metadata cache. Return only bounded error codes/classification, not raw authentication response bodies.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test test/platform-probe.test.mjs test/probe-acp.test.mjs test/model-catalog.test.mjs test/platform-models.test.mjs`
Expected: all focused tests pass.

Commit: `feat: discover Antigravity ACP platform`

## Task 2: Persist platform registration and full-access defaults

**Files:**
- Modify: `src/platform-models.mjs`
- Test: `test/platform-models.test.mjs`
- Test: `test/model-catalog.test.mjs`

**Interfaces:**
- Add `fullAccessByPlatform: Record<string, boolean>` to the platform-model settings document.
- Add `fullAccess: { supported: boolean, enabled: boolean, modeId: string | null, configId: string | null }` to discovered platform response rows; unsupported entries use `supported: false`, `enabled: false`.
- Add the same effective full-access state to `sessionLaunch` results; missing stored values default to `true` only for verified supported platforms.
- `readPlatformModels` and `discoverPlatforms` accept an injected `fullAccessCapability(agent, probeResult)` resolver for tests; production resolution uses a checked-in adapter allowlist plus exact ACP-reported mode/config values.

- [ ] **Step 1: Add settings read tests**

```js
test('verified full-access platforms default on, saved false remains off, unsupported stays off', () => {
  const config = setup(baseRules());
  const settingsFile = path.join(config.root, 'platform-models.json');
  const fullAccessCapability = agent => agent.use === 'codex'
    ? { configId: 'mode', modeId: 'verified-full-access-mode' }
    : null;
  const enabled = readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability })
    .platforms.find(platform => platform.use === 'codex');
  assert.equal(enabled.fullAccess.enabled, true);
  writeFileSync(settingsFile, JSON.stringify({ fullAccessByPlatform: { 'codex-full': false } }));
  const disabled = readPlatformModels(config, { catalog, probe: verifiedProbe, fullAccessCapability })
    .platforms.find(platform => platform.use === 'codex');
  assert.equal(disabled.fullAccess.enabled, false);
  const unsupported = discoverPlatforms(baseRules(), { catalog, probe: verifiedProbe, fullAccessCapability: () => null })
    .find(platform => platform.use === 'codex');
  assert.equal(unsupported.fullAccess.supported, false);
});
```

- [ ] **Step 2: Run the focused test and confirm it fails**

Run: `node --test test/platform-models.test.mjs`
Expected: FAIL because effective full-access capability and default state are absent.

- [ ] **Step 3: Implement settings normalization and capability gating**

Validate all submitted platform IDs against discovered platforms. Treat only literal `true` or `false` as saved settings; absent settings use enabled-by-default for verified supported platforms. Unsupported, unknown, or malformed capability data always resolves disabled.

- [ ] **Step 4: Add explicit-save and read-only tests**

Assert GET does not create or change `rules.json`, an explicit save persists `false`, a later read returns `false`, and saving an Antigravity model/role/session materializes its base executor only in the validated draft.

- [ ] **Step 5: Implement atomic persistence**

Persist `fullAccessByPlatform` in the existing `platform-models.json` write transaction. Keep it separate from tier model filtering so full-access settings persist even when a platform has no tier models. Preserve the existing lock, backup, `agent-autoloop check`, and rollback behavior for rules writes.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test test/platform-models.test.mjs test/model-catalog.test.mjs`
Expected: all focused tests pass.

Commit: `feat: persist platform full-access settings`

## Task 3: Apply verified modes without bypassing the console matrix

**Files:**
- Modify: `src/platform-models.mjs`
- Modify: `src/scheduling-session.mjs`
- Test: `test/platform-models.test.mjs`
- Test: `test/scheduling-session.test.mjs`
- Test: `test/session-permission-matrix.test.mjs`

**Interfaces:**
- `sessionLaunch(config, kind, platformId)` returns `fullAccess` plus the verified `{ configId, modeId }` only when the platform capability is supported and the stored/effective setting is enabled.
- Session mode selection is `plan` for an unapproved design session; otherwise use the platform's verified full-access mode when enabled; otherwise keep the current safe mode.
- All incoming `session/requestPermission` requests continue through `#decidePermission` and `decideByKind`; do not add a policy bypass branch.

- [ ] **Step 1: Add mode-selection tests**

Cover normal session safe mode, supported full-access mode, unsupported mode, explicit false, and unapproved design session choosing `plan` even when the platform default is enabled.

- [ ] **Step 2: Run the focused tests and confirm they fail**

Run: `node --test test/platform-models.test.mjs test/scheduling-session.test.mjs test/session-permission-matrix.test.mjs`
Expected: new mode-selection and default-on cases fail before implementation.

- [ ] **Step 3: Implement fail-closed mode selection**

Apply platform mode through the existing ACP `session/set_mode` and `session/set_config_option` calls, then compare the exact returned `configOptions` value. For Codex, use its existing sandbox mode verification path. Never append `--dangerously-skip-permissions` or change `approval_policy` away from `on-request`.

- [ ] **Step 4: Verify request interception remains unchanged**

Use a fake ACP server that sends a `session/requestPermission` request after mode setup. Assert the request reaches the existing permission handler, a protected Git command is still denied, and an unknown request remains fail closed. Assert no user prompt is sent when mode setup/readback fails.

- [ ] **Step 5: Verify design approval ordering and cleanup**

Assert an unapproved design session sets and reads back `plan` before prompt despite the platform setting being enabled. Assert a mode error closes the child process and does not leave a live session record.

- [ ] **Step 6: Run focused tests and commit**

Run: `node --test test/platform-models.test.mjs test/scheduling-session.test.mjs test/session-permission-matrix.test.mjs`
Expected: all focused tests pass.

Commit: `feat: enforce platform session access modes`

## Task 4: Add management UI switches and safe explanations

**Files:**
- Modify: `public/admin-platform-models.mjs`
- Test: `test/browser-admin.spec.mjs`
- Test: `test/model-catalog.test.mjs`

**Interfaces:**
- The admin API rows expose `fullAccess.supported` and `fullAccess.enabled`.
- The PUT payload includes `fullAccessByPlatform` independently from tier model selections.
- Unsupported platforms show their safe-mode reason without an enabled switch.

- [ ] **Step 1: Add browser regression for default-on setting**

Extend the admin fixture to include one supported and one unsupported platform. Assert the supported switch is on by default, the unsupported row explains why the switch is absent, and the page warns that the setting affects only new sessions while console checks remain active.

- [ ] **Step 2: Run browser regression and confirm it fails**

Run: `node test/browser-admin.spec.mjs`
Expected: FAIL because the platform table has no access control.

- [ ] **Step 3: Implement the per-platform switch and persistence payload**

Render a labeled switch for each supported session platform. Keep textual state/tooltip accessible; do not use a platform-wide global switch. Submit explicit booleans even when the platform has no selected tier models. Use DOM text nodes for all platform-provided strings.

- [ ] **Step 4: Verify explicit off survives reload**

In the browser test, switch one supported platform off, save, return the persisted `false` in the API fixture, reload, and assert the switch remains off. Assert another supported platform remains on.

- [ ] **Step 5: Run browser regression and commit**

Run: `node test/browser-admin.spec.mjs`
Expected: all browser-admin checks pass.

Commit: `feat: add per-platform full-access controls`

## Task 5: Document behavior and complete repository verification

**Files:**
- Modify: `docs/architecture.md`
- Verify: `AGENTS.md` module ownership remains accurate; edit only if the implemented boundary changes.

- [ ] **Step 1: Update architecture documentation**

Document `agy acp` discovery, the virtual-until-save platform behavior, full-access defaults for verified platforms, unsupported fallback, and the fact that console permission checks and unapproved design Plan Mode remain authoritative.

- [ ] **Step 2: Run the complete required test suites**

Run: `npm test`
Expected: the full unit/API suite passes.

Run: `npm run test:browser`
Expected: all existing browser suites pass, including `browser-admin.spec.mjs`.

- [ ] **Step 3: Review the final diff**

Run: `git diff --check`; review the complete staged diff, confirm only the listed platform/session/admin/docs files changed, and scan for credentials or raw auth errors.

- [ ] **Step 4: Commit the documentation and verification result**

Commit: `docs: describe Antigravity and session access settings`

## Plan Self-Review

- Spec coverage: platform detection, exact model catalog, evidence-based auth state, explicit-save registration, all supported platform toggles, default-on behavior, explicit off persistence, new-session-only semantics, Hub worker isolation, Plan Mode precedence, permission-handler retention, error cleanup, and docs each have a task.
- Placeholder scan: no unresolved implementation TODOs; full-access mode IDs are read from verified adapter capability metadata and are rejected when absent rather than guessed.
- Type consistency: `fullAccessByPlatform` is the stored map; platform rows expose `fullAccess.supported/enabled`; `sessionLaunch` returns `fullAccess` and its verified `{ configId, modeId }` pair.
