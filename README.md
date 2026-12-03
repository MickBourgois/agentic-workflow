# agentic-workflow

A portable, risk-adaptive delivery workflow for agentic coding. It turns one
executable tracker card into one isolated implementation, independently reviewed at
the card's actual risk level, reworked in bounded fresh contexts, and shipped
through normal repository gates.

The repository is the source of truth. Consumer projects receive managed copies
plus a small project-owned configuration file. Updates are checksum-aware and do
not silently overwrite local edits.

## Presentation website

Run `npm run site:dev` to open the French presentation and documentation website
at `http://127.0.0.1:4173`. Build the static files with `npm run site:build`.
See [website/README.md](website/README.md) for hosting and configuration.

## What is it?

The workflow packages:

- `/harden-card`;
- `/start-card`, `/implement`, `/code-review`, `/rework`, and
  `/ship-production-change`;
- Codex custom agents for implementation, review, rework, and shipping;
- Claude Code command adapters for the same phase contracts;
- a deterministic `simple / standard / complex / critical` classifier and model
  router;
- state, retry, exact-head review, resume, and clean-context contracts;
- a one-card runner and an optional outer backlog loop;
- an idempotent installer/updater with a managed-file manifest.

Linear is the tracker adapter. Codex and Claude Code support automated
fresh-context orchestration. The cards and codebase may belong to any product or
technology stack.

## Architecture

```text
explicit card
    |
    v
readiness and routing in /start-card
    |
    +--> critical safety override?
    |         |
    |         +--> critical
    |
    +--> evidence score --> simple | standard | complex
                              |
                              v
                    persisted routing comment
                              |
                              v
                     /start-card orchestrator
                              |
                   fresh implementation agent
                              |
                 exact-head independent review(s)
                       |                 |
                    approved          findings
                       |                 |
                       |          fresh /rework
                       |                 |
                       +<--- fresh review on new head
                              |
                        reuse focused proof or run required gate
                              |
                        fresh shipper
                              |
                      PR -> CI -> merge
                              |
                    deployment proof -> DONE
```

The core seam is small: project config + a card ID enter; durable Git/tracker
evidence and a terminal result leave. Agent conversations are deliberately not
shared between implementation, review, rework, and shipping.

Repository layout:

```text
workflow/
  skills/             canonical skill contracts
  agents/codex/       custom-agent definitions
  commands/claude/    thin Claude Code adapters
  config/             generic defaults and schema
  contracts/          delivery, tracker, project integration
  orchestrator/       shared state machine and CLI runners
  schemas/            structured runner output
scripts/
  agent-workflow.mjs  installer/updater
  smoke-test.mjs
  scan-secrets.mjs
tests/
```

## Requirements

- Git
- Node.js 20+
- Codex CLI or Claude Code CLI for automated card/backlog runs
- Linear issue CRUD exposed to the agent session
- the routed model names available on the selected host

There are no runtime npm dependencies.

## Installation

Clone this repository, then install into a Git repository root:

```bash
./install.sh /path/to/project
```

The installer:

- verifies the target is a Git repository root;
- installs skills under `.agents/skills/`;
- installs Codex agents under `.codex/agents/`;
- installs Claude commands under `.claude/commands/`;
- installs the runtime and contracts under `.agent-workflow/`;
- creates `agent-workflow.config.json` only when absent;
- adds a marked ignore block without replacing the project's `.gitignore`;
- writes `.agent-workflow/manifest.json` with SHA-256 checksums and version.

It never reads or copies `.env`, credentials, user-level Codex/Claude settings,
or any file outside the explicit managed payload.

After installation, set the Linear team:

```json
{
  "tracker": {
    "provider": "linear",
    "team": "Your Linear Team"
  }
}
```

Commit the managed workflow files and `agent-workflow.config.json` in the consumer
project. Keep `.agent-workflow.local.json` uncommitted for machine-only overrides.

## Update

Update this source checkout, then apply the new version:

```bash
git pull --rebase
./update.sh /path/to/project
```

For each managed path, the updater compares:

1. the current file checksum;
2. the checksum recorded when it was installed;
3. the incoming source checksum.

Pristine managed files update atomically. Manually modified files remain in place;
incoming content is written under `.agent-workflow/conflicts/<run>/...` and the
command exits with status 2. Obsolete pristine managed files are moved to a
recoverable `.agent-workflow/backups/<run>/...` path. Project config, local config,
and user files are never treated as managed payload.

The installed version is available in `.agent-workflow/VERSION` and
`.agent-workflow/manifest.json`.

## Configuration

Configuration has three layers:

1. generic defaults managed by this repository;
2. `agent-workflow.config.json`, owned and versioned by the consumer project;
3. `.agent-workflow.local.json`, owned by one machine/user and gitignored.

The workflow auto-detects the base branch, package manager, install command, and a
standard full-check script. Configure only values that differ: Linear team,
nonstandard status/label names, worktree location, validation command, or the
names of local environment files that an isolated worktree must carry.

See [Configuration](docs/CONFIGURATION.md) for the complete shape and precedence.

## Daily workflow

1. Start an executable card directly. Use `/harden-card` to resolve a genuine
   gap in scope, acceptance criteria or dependencies.

   ```text
   /start-card PROJ-123
   ```

2. To choose the engine explicitly from a terminal:

   ```bash
   node .agent-workflow/bin/run-card.mjs PROJ-123 --engine claude
   ```

3. Preview the command without launching an assistant:

   ```bash
   node .agent-workflow/bin/run-card.mjs PROJ-123 --engine claude --dry-run
   ```

4. Optional outer backlog traversal:

   ```bash
   node .agent-workflow/bin/backlog-loop.mjs --engine claude --max-cards 3
   ```

Use `--engine codex` to select Codex explicitly. New terminal deliveries default
to Codex when the flag is omitted. An existing card resumes with its saved
engine. The assistant-native command uses the assistant in which you launch it.
The backlog loop uses its selected engine for the selector and starts a separate
top-level process per card. It stops on `needs_human`, `failed`, an empty eligible
backlog, or the safety limit.

### Claude Code setup

Use Claude Code 2.1.335 or later with access to the pinned Haiku, Sonnet and Opus
models. Configure Linear so its MCP tools are available to Claude Code in the
project and its worktrees. Headless orchestration and write-capable phases use
Claude Code's `dontAsk` mode and your existing tool permissions. Approve only the
project's required Git, validation, tracker and shipping operations through
normal Claude Code settings. Denied actions are surfaced as blockers. The
backlog selector uses plan mode with built-in tools disabled and needs
read access to Linear. Reviews have no shell or MCP tools.

Inspect the profile with
`node .agent-workflow/bin/agent-workflow.mjs routes --engine claude`.
Raw CLI evidence and review context stay local under `.delivery`.

Manual phase commands remain available when deliberately bypassing orchestration:

```text
/implement PROJ-123 in <worktree>, base <sha>, route <model/reasoning>
/code-review PROJ-123, base <sha>, head <sha>, slot <single|A|B>
/rework PROJ-123 at <head> using <structured findings>
/ship-production-change PROJ-123 at approved head <sha>
```

Each manual phase still runs in a new task/context and stops at its contract.

Phase handoffs verify still-valid exact-pair raw receipts before executing missing
checks; they do not by themselves require another test run. See the delivery
contract for receipt verification and cost inspection using existing timestamps.

Implementation and rework record successful focused checks for the new commit
before review, including any build or early gate mandated by project/card
instructions. A bounded correction may receive an incremental review using only that slot’s own
previous receipt from local state; missing local context, sensitive or uncertain
impact requires the complete diff. Reviews explicitly approve code and focused
checks. Once all slots approve,
`reviews_approved` enters `VALIDATING`. Eligible simple and standard changes
reuse their reviewed focused proof as the local gate. Other changes run the
required gate on the exact base/head. Critical and uncertain changes require
full validation. New deliveries get at most one rework and two review rounds.
The PR runs required checks before merge, then shipping verifies the matching
deployment. Scheduled regressions run independently. See the integration contract.
When `commands.validationProof` is not configured, verifying the proof's
authenticity and freshness remains the responsibility of the project workflow;
the CLI still requires an exact-pair, passing required-gate record.

## Agents

- **Orchestrator (`/start-card`)** reconciles durable state and dispatches phases;
  it does not implement.
- **Implementer** changes one card in one worktree, validates, commits, and stops.
- **Reviewer** is read-only and sees the card plus fixed base/head, not the
  implementation conversation.
- **Reworker** receives confirmed structured findings only, commits the smallest
  corrections, and stops before fresh review.
- **Shipper** accepts exact-head approvals, owns PR/CI/merge/deployment/cleanup,
  and never edits application code.

## Skills and commands

- `/harden-card`: resolve concrete readiness gaps and persist the route.
- `/rework`: reproduces and fixes only confirmed findings. It never self-approves
  or continues into shipping.
- `/start-card`: the one-card orchestrator and resume entry point.
- `/code-review`: independent exact-head spec + standards review.
- `/ship-production-change`: the final protected integration gate.

Codex discovers the canonical skills in `.agents/skills`. Claude Code commands
are thin adapters that read those same files, avoiding two drifting copies.

## Models and reasoning

| Complexity | Implementation | Review |
|---|---|---|
| simple | Luna 6 / low | 1 × Luna 6 / high |
| standard | Luna 6 / high | 1 × Sol 6.1 / medium |
| complex | Sol 6.1 / medium; high for score ≥15 or high-risk dimensions | 1 × Sol 6.1 / high |
| critical | Sol 6.1 / high | Sol 6.1 / high + Sol 6 / high, independent |

Rework follows implementation routing. A repeated matching blocker gets at most
one escalation to Sol 6.1 / high. Sol 6.1 / high routes do not escalate.
The orchestrator and shipper use Sol 6.1 / medium; the backlog selector uses Luna 6 /
low. Sol 6 remains only as the second critical reviewer to preserve review by
distinct models. The executable routing source is
`workflow/config/defaults.mjs` and is covered by tests.

This routing favors Luna for bounded work, Sol 6.1 for broad or sensitive work,
and a second model for critical review. Reasoning effort grows with the task's
complexity; it is not fixed at `high` for every phase. Astra is not a default
route. According to the [OpenAI model catalog](https://developers.openai.com/api/docs/models),
Sol 6.1 costs one fifth as much as Astra per API input or output token, while
Luna 6 costs one twentieth as much as Sol 6.1. These are per-token prices, not
measured workflow savings: reasoning effort and retries also affect usage.

## Tests and security

```bash
npm test
npm run smoke
npm run scan:secrets
npm run check
```

The smoke test installs into a temporary Git repository, runs a second install,
updates it, verifies expected files, and confirms user files/config survive. The
test suite also exercises conflicts, source-independent runtime execution,
classification routes, exact-head review receipts, bounded rework, and escalation.

The repository intentionally excludes environment files, credentials, caches,
logs, sessions, runtime state, conflict payloads, and backups. Run the secret scan
before release.

## Version 0.4.0

- Optional `commands.validationProof` binds and verifies immutable validation
  receipts against the delivered commit.
- Optional `commands.completionCheck` reconciles project evidence before `DONE`;
  a failed check leaves the delivery in `SHIPPING`.
- Generated checkpoints preserve validation and escalation
  evidence; `delivery-state.mjs summary` provides a compact status view.
- The shipper owns CI observation; domain reviews trace rules through code,
  explanations, documentation, and regression tests.

Both hooks default to `null`. Updating existing projects preserves their config;
activating project-specific checks requires their own Node entry points.

## Version 0.8.2

CLI reviewer fallback uses `run-review.mjs` with exact routing, a direct fresh
read-only exec, delegation disabled and a structured exact-pair/slot receipt.
Missing inspection, failed/timed-out runs and stale results cannot produce an
accepted receipt or advance delivery state. The orchestrator still evaluates
actual review coverage from private command events.

Evidence commands and CLI reviews retain their own process handle and expose
safe lifecycle metadata. Bounded cancellation stops only that child and keeps
failed raw proof; diagnostics never require global process arguments or guessed
PID termination. See the delivery contract for CLI usage and ownership limits.

Run deterministic process/dispatch checks with
`node --test tests/owned-process.test.mjs tests/run-review.test.mjs`.
`node scripts/review-smoke.mjs --live` additionally installs into a synthetic
Git fixture and performs a real read-only reviewer-B inference. It requires a
Codex CLI supporting `--no-daemon`, `--disable multi_agent` and the routed model;
it is opt-in, incurs inference usage and never accesses a live tracker or product
service. See [targeted validation](docs/PILOT-FIXES-VALIDATION.md).

## Version 0.8.1

New deliveries verify prepared Git isolation before initialization and before
starting implementation. Failed preparation cannot create state/checkpoints;
existing delivery files must be resumed rather than overwritten.

`delivery-evidence.mjs` captures commands with private raw stdout/stderr, actual
Git identity and hashes, and collects explicit browser/comparison artifacts.
New CLI states require clean committed-head focused/gate bundles and verified
archival before DONE. Precommit and expected-red runs retain their original
identity. Existing state policies and historical receipts are not migrated.
See the [raw evidence protocol](workflow/contracts/delivery.md#prepared-isolation-and-raw-evidence).

## Version 0.8.0

Reviews separate evidenced blocking defects (`findings`, P0-P2) from optional
advice (`suggestions`, P2-P3). A review can approve with suggestions or no remarks.
The same blocking policy applies to rework and PR threads. The state machine
rejects contradictory approvals, P3 blockers, incomplete evidence and omitted
independent blockers. Re-review preserves settled scope/design choices while
checking corrections and real regressions; newly discovered defects still block.

Hardening uses six core card sections and adds risk-specific detail only when
relevant. Mandatory additions require an accepted requirement, applicable project
rule or credible failure mode; optional ideas do not expand acceptance criteria.
The default two-rework limit, critical dual reviews, full final gate and project
protections remain. Source CI cancels obsolete runs and avoids duplicate branch
push/PR checks. This release does not replace consumer local gates with GitHub CI
or promise measured delivery-time savings.

Local state remains format 2. Existing approved receipts without findings stay
valid; historical state/checkpoints are never rewritten by update. Before resuming
pending old findings, confirm their evidence against the blocking policy; ambiguous
or P3-only legacy blockers require human reconciliation instead of silent removal.

## Version 0.7.1

The legacy `/harden-project-cards` alias has been retired. Use `/harden-card`.
Updates preserve pristine legacy files in `.agent-workflow/backups/`.

## Version 0.7.0

Focused checks → commit → independent code reviews → bounded corrections/reviews
→ required gate on the approved base/head → delivery approval → shipping.
Shipping reuses fresh proof and re-verifies it without rerunning the gate.
Classification, critical dual reviews, project validation profiles and protected
shipping rules are unchanged.

Local state format 2 adds VALIDATING; the terminal runner schema and marked
tracker comment ownership are unchanged. Existing format 1 deliveries are not
automatically rewritten. See the [legacy resume rules](workflow/contracts/delivery.md#compatibility-with-deliveries-started-before-070)
and [changelog](CHANGELOG.md), especially before resuming incomplete checkpoints.

## Versioning

The current source version is `0.10.0`. Releases use SemVer tags such as `v0.7.0` and
`v1.0.0`.

## Current limitations

- Linear is the only tracker adapter.
- Claude uses pinned Anthropic model IDs. Accounts or gateways that cannot
  provide those exact models cannot use that Claude route.
- Smoke tests verify installation and orchestration logic without mutating a live
  tracker, opening a PR, or deploying.

## License

MIT
