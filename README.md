<div align="right">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</div>

# NoMoTo

**AI Agent Development Environment (ADE) & local Agent Harness control plane — carry work across projects, sessions, and review through to a verifiable delivery.**

NoMoTo coordinates the tools you already use, such as Codex, Claude Code, WorkBuddy, and Antigravity. It is **not** another model client, and it does not replace the upstream Agent Autoloop runtime.

![NoMoTo web console overview](docs/homepage-assets/overview.jpg)

<p align="center"><em>NoMoTo web console · overview · production UI captured with test data</em></p>

[简体中文](README.zh-CN.md) · [Install guide](docs/install/playbook.md) · [Architecture](docs/architecture.md) · [Scheduling contract](docs/scheduling-contract.md)

## From a request to a finished handoff

NoMoTo is for work that spans more than one agent window: it coordinates the workflow while each agent works in the target project's own workspace.

```mermaid
flowchart LR
    A[Define the goal] --> B[Decompose into dependent tasks]
    B --> C[Dispatch to agents in project workspaces]
    C --> D[Review independently]
    D -->|Findings| C
    D --> E[Deliver with status and artifacts]
```

| Coordinate | Inspect | Deliver |
| --- | --- | --- |
| Rules, runs, retries, scheduling sessions, and dependency-aware DAG work | Progress, blockers, decisions, review status, token usage, and reported cost | Review outcomes, completion reports, and session artifacts—without taking ownership of the target project |

### See the real interface

These screenshots are from NoMoTo's production interface and use test data. They are not mockups or real users' production records. The repository's [design-baseline notes](docs/2026-12-21-harmony-v7-before-after.md) describe their source.

<table>
  <tr>
    <td width="50%"><img src="docs/homepage-assets/dag.jpg" alt="NoMoTo DAG view showing dependent work on the real interface"><br><sub>DAG workflow · production UI with test data</sub></td>
    <td width="50%"><img src="docs/homepage-assets/run-detail.jpg" alt="NoMoTo run details on the real interface"><br><sub>Run details · production UI with test data</sub></td>
  </tr>
</table>

## What NoMoTo does

- **Coordinates multiple agents and platforms.** View rules, active and queued runs, retries, and scheduling sessions from one local console.
- **Organizes work as dependent tasks.** Break larger jobs into DAG nodes, track execution, and coordinate parallel work and integration.
- **Keeps work visible across runs.** Inspect results, failure reasons, session links, blockers, and progress instead of relying on a single agent window.
- **Makes review and handoff part of the workflow.** Track review, rework, decision cards, completion reports, and artifacts.
- **Leaves project execution where it belongs.** NoMoTo is the control plane. Target-project code, tests, Git history, and release decisions remain in their own workspaces and repositories.

## Where NoMoTo fits

| | Agent tools (Codex, Claude Code, WorkBuddy, etc.) | NoMoTo |
| --- | --- | --- |
| Primary responsibility | Execute a task in an agent session | Coordinate work across agents, projects, and runs |
| Focus | The current session and its tools | Scheduling, dependencies, progress, review, and handoff |
| Relationship | Provides the execution platform | Uses configured platforms; does not replace their models or runtimes |

## Architecture and boundaries

```mermaid
flowchart LR
    U[You · browser or client] --> N[NoMoTo local control plane]
    N --> H[Agent Autoloop Hub]
    H --> A[Configured agent platforms]
    A --> W[Target project workspaces]
    W --> R[Tests · review · delivery]
```

- This repository contains the console and control-plane additions, **not the complete upstream Agent Autoloop runtime**.
- Runtime configuration, credentials, rules, and project code belong to your local environment; they are not published as repository data.
- The control plane coordinates execution. It does not authorize a target project's deployment, publication, or production-data changes.

## Quick start

### Recommended: let your local agent guide setup

On Windows, the native launcher is also available: place the repository in a stable directory and run `NoMoTo.cmd`. First-time setup and startup are confirmed separately; WSL is not required. See the [Windows guide](docs/install/windows.md) for supported environments and checks.

On macOS or Linux, open the cloned repository in a local agent such as Claude Code or Codex and ask it to follow the setup playbook:

> Read `docs/install/playbook.md` and help me install NoMoTo step by step. Ask me to enter secrets only in my local terminal.

The playbook checks prerequisites, installs dependencies, guides local runtime configuration, starts the console, and verifies it. The upstream runtime is fetched only with your approval. **Do not paste API keys or other secrets into a chat.**

- Local console: `http://127.0.0.1:50761` (the port can be configured).
- An optional remote channel and mobile-app binding are documented in the setup guide.

### Manual: macOS / Linux

Requires Node.js 24+ and an already configured local Agent Autoloop runtime directory.

```bash
npm ci
AGENT_AUTOLOOP_HOME="$HOME/.agent-autoloop" AUTOLOOP_CONSOLE_PORT=50761 npm start
```

Open `http://127.0.0.1:50761`; press Ctrl+C to stop. If no port is set, the console selects an available port. `AGENT_AUTOLOOP_HOME` should point to the existing runtime data directory (normally `~/.agent-autoloop`), not a second copy. It should contain `config.json`, `rules.json`, and the installed `app/bin/agent-autoloop.ts`.

For configuration details, project discovery, and platform checks, see [Setup](docs/setup.md).

## Security boundaries

- The console listens on `127.0.0.1` by default. **There is no remote authentication in the default setup; do not expose it directly through port forwarding or to the public internet.** Remote access requires additional HTTPS, device-level authentication, and private-network/VPN or equivalent protection.
- The upstream owner key is used server-side and is not sent to the browser. Write requests are constrained by local-origin checks and fixed upstream routes; CORS is not enabled.
- Rule changes are checked by the installed `agent-autoloop check` before replacing the existing rules file. A failed check leaves the original file unchanged.
- Rule permissions follow the selected agent platform; NoMoTo does not define `access` per rule.

Read the full [architecture](docs/architecture.md) and [scheduling contract](docs/scheduling-contract.md) before extending integrations.

## Verify

```bash
npm test
npm run test:browser
```

Browser tests use a temporary profile and a fake Hub; they do not call real models. CI runs the checks with Node.js 24.

## Project links

- [Install playbook](docs/install/playbook.md) · [Windows install](docs/install/windows.md) · [Setup reference](docs/setup.md)
- [Architecture](docs/architecture.md) · [Scheduling contract](docs/scheduling-contract.md) · [Review severity](docs/review-severity.md)
- [Why build a harness above agent harnesses?](docs/2026-12-15-nomoto-harness-article.md)
- [Contributing](AGENTS.md) · [License](LICENSE)

---

<p align="center"><sub>Local-first orchestration for agent work that needs to keep moving.</sub></p>
